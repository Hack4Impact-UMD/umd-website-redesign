/**
 * Pushes project bundles (zips) to Firestore and Storage.
 *
 * Each bundle is a zip holding one folder with:
 *   project.json          the project fields (title, path, summary, blurb, ...)
 *   logo.<png|jpg|webp>   optional nonprofit logo
 *   screenshot-<i>.<ext>  optional product screenshots (screenshot_<i> also works)
 * macOS metadata (__MACOSX/, ._*) is ignored.
 *
 * Matching: a bundle updates the live project whose `path` matches, or failing
 * that whose `repoURL` matches; otherwise it is created under the next free
 * numeric ID. An updated project always keeps its live `path`, so its page
 * URL does not change (e.g. the CCF bundle's `childrens-cancer-foundation`
 * lands on the live `ccf`); the dry run notes when the two differ.
 *
 * Members: `memberIds` in project.json are member slugs (`first-last`). Each
 * is resolved against the live members collection by name; a slug with no
 * live member (or more than one) is dropped and listed. Resolved members are
 * added to the project's live members (none are removed), and each member's
 * `projectIds` gets the project too, because the FireCMS save callbacks that
 * normally keep both sides in step do not run for Admin SDK writes.
 *
 * Images: every image is converted to WebP before upload. Screenshots keep
 * their aspect ratio and are scaled to fit 1920x1920 (never enlarged), which
 * keeps text sharp on high-density screens at the hero size; logos fit
 * 512x512 and are encoded losslessly. Metadata is stripped. Converted files
 * are also written to scripts/output-project-bundles/<path>/ so a dry run can
 * be inspected. Uploads go to `projects/<firestore-id>/<kind>-<hash>.webp`;
 * an image already at its path is not uploaded again, and old images are
 * never deleted. The logo replaces the first project image; screenshots, when
 * a bundle has any, replace the live list.
 *
 * Usage:
 *   node push-project-bundles.mjs                            # dry run, every zip in data/projects
 *   node push-project-bundles.mjs needymeds                  # dry run, one bundle (name or zip path)
 *   node push-project-bundles.mjs --dir <dir>                # other bundle directory
 *   node push-project-bundles.mjs --commit                   # writes
 *   node push-project-bundles.mjs --restore <backup.json> [--commit]
 *
 * Before committing, every document the push touches is saved to
 * scripts/output-project-backup/, and the printed --restore command puts them
 * back (deleting any document the push created). Uploaded images are left.
 *
 * Credentials come from the Admin SDK, which bypasses firestore.rules. Use
 * GOOGLE_APPLICATION_CREDENTIALS, or `gcloud auth application-default login`
 * with GOOGLE_CLOUD_PROJECT=umd-website-f3e79. Requires `npm --prefix
 * frontend ci` for sharp and fflate.
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT ?? 'umd-website-f3e79';
/** Matches APP_FIREBASE_STORAGE_BUCKET, which the API serves /api/media from. */
const STORAGE_BUCKET = process.env.STORAGE_BUCKET ?? `${PROJECT_ID}.firebasestorage.app`;
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, '../..');
const CONVERTED_DIR = path.join(SCRIPTS_DIR, 'output-project-bundles');
const BACKUP_DIR = path.join(SCRIPTS_DIR, 'output-project-backup');
const COLLECTIONS = new Set(['members', 'projects']);
const BATCH_SIZE = 450;

/** Screenshot and logo encoding. See the header comment for the reasoning. */
export const SCREENSHOT_MAX = 1920;
export const LOGO_MAX = 512;
const SCREENSHOT_WEBP = { quality: 86, alphaQuality: 100, smartSubsample: true, effort: 6 };
const LOGO_WEBP = { lossless: true, effort: 6 };

const SOURCE_IMAGE = /\.(png|jpe?g|webp)$/i;
const PROJECT_FIELDS = ['title', 'summary', 'blurb', 'nonprofitName', 'repoURL', 'hostedProjectURL', 'imageAltText'];

const loadAdmin = () => {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  return {
    ...require('firebase-admin/app'),
    ...require('firebase-admin/firestore'),
    ...require('firebase-admin/storage'),
  };
};

/** sharp and fflate are not dependencies here; they are installed for the frontend. */
const loadFrontendModule = (name) => {
  const require = createRequire(path.join(REPO_ROOT, 'frontend/package.json'));
  try {
    return require(name);
  } catch {
    throw new Error(`${name} not found: run \`npm --prefix frontend ci\` first`);
  }
};

// ---------------------------------------------------------------------------
// Encoding of live documents (JSON-safe, so the planner is pure and backups
// restore Timestamps and references faithfully). Same format as push-roster.

export const encode = (value, types) => {
  if (value instanceof types.Timestamp) return { __type__: 'timestamp', value: value.toDate().toISOString() };
  if (value instanceof types.DocumentReference) return { __type__: 'reference', path: value.path };
  if (Array.isArray(value)) return value.map((entry) => encode(entry, types));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, encode(entry, types)]));
  }
  return value;
};

const decode = (value, { Timestamp, db }) => {
  if (Array.isArray(value)) return value.map((entry) => decode(entry, { Timestamp, db }));
  if (value && typeof value === 'object') {
    if (value.__type__ === 'timestamp') return Timestamp.fromDate(new Date(value.value));
    if (value.__type__ === 'reference') return db.doc(value.path);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, decode(entry, { Timestamp, db })]));
  }
  return value;
};

const toTimestamp = (isoDate) => ({ __type__: 'timestamp', value: new Date(`${isoDate}T00:00:00.000Z`).toISOString() });

// ---------------------------------------------------------------------------
// Pure planning.

export const slugify = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const memberSlug = (data) => slugify(`${data.firstName ?? ''} ${data.lastName ?? ''}`);

/** Mirrors normalizeRelationIds in functions/src/utils/relations.ts. */
const toRelationId = (value) => {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (value && typeof value === 'object') {
    if (typeof value.id === 'string' || typeof value.id === 'number') return toRelationId(value.id);
    if (typeof value.path === 'string') return value.path.split('/').filter(Boolean).pop() ?? null;
  }
  return null;
};

const relationIds = (value) => [...new Set((Array.isArray(value) ? value : []).map(toRelationId).filter(Boolean))];
const union = (...lists) => [...new Set(lists.flat())];

const normalizeRepo = (url) =>
  String(url ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');

const indexBy = (entries, keyOf) => {
  const map = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (key) map.set(key, map.has(key) ? 'ambiguous' : entry);
  }
  return map;
};

const changedFields = (before, after) =>
  [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])]
    .filter((key) => JSON.stringify(before?.[key]) !== JSON.stringify(after[key]))
    .sort();

/**
 * Plans every write and upload without touching Firestore or Storage.
 * Live documents are `[{ id, data }]` with `data` encoded; each bundle is
 * `{ name, project, logo, screenshots }` where images are already converted
 * (`{ fileName, mimeType, width, height, buffer }`).
 */
export const planBundles = ({ bundles, liveProjects, liveMembers }) => {
  const warnings = [];
  const uploads = [];
  const writes = new Map();

  const projectByPath = indexBy(liveProjects, (live) => String(live.data.path ?? '').trim().toLowerCase());
  const projectByRepo = indexBy(liveProjects, (live) => normalizeRepo(live.data.repoURL));
  const memberBySlug = indexBy(liveMembers, (live) => memberSlug(live.data));
  const liveMemberById = new Map(liveMembers.map((live) => [live.id, live.data]));
  let nextId = Math.max(0, ...liveProjects.map((live) => Number(live.id)).filter(Number.isInteger)) + 1;
  const claimed = new Set();

  for (const bundle of bundles) {
    const json = bundle.project;
    const byPath = projectByPath.get(json.path.toLowerCase());
    const byRepo = json.repoURL ? projectByRepo.get(normalizeRepo(json.repoURL)) : undefined;
    if (byPath === 'ambiguous') throw new Error(`${bundle.name}: more than one live project has path ${json.path}`);
    let live = byPath ?? null;
    let matchedBy = 'path';
    if (!live && byRepo === 'ambiguous') {
      throw new Error(`${bundle.name}: more than one live project has repoURL ${json.repoURL}`);
    }
    if (!live && byRepo) {
      live = byRepo;
      matchedBy = 'repoURL';
    }
    const id = live ? live.id : String(nextId++);
    if (claimed.has(id)) throw new Error(`${bundle.name}: another bundle in this push already targets projects/${id}`);
    claimed.add(id);
    const before = live?.data ?? null;
    const doc = before ? structuredClone(before) : {};

    for (const field of PROJECT_FIELDS) {
      if (json[field]) doc[field] = json[field];
    }
    doc.isFeatured = json.isFeatured === true;
    doc.isCurrentProject = json.isCurrentProject === true;
    if (json.startDate) doc.startDate = toTimestamp(json.startDate);
    else if (!before) doc.startDate = null;

    if (!before) {
      doc.path = json.path;
    } else if (before.path !== json.path) {
      warnings.push(`${bundle.name}: matched projects/${id} by ${matchedBy}; using live path "${before.path}" instead of "${json.path}"`);
    }

    // Members: slug -> live member ID. Unknown and ambiguous slugs are dropped.
    const missing = [];
    const ambiguous = [];
    const resolved = [];
    for (const slug of json.memberIds ?? []) {
      const match = memberBySlug.get(slugify(slug));
      if (!match) missing.push(slug);
      else if (match === 'ambiguous') ambiguous.push(slug);
      else resolved.push(match.id);
    }
    if (missing.length) warnings.push(`${bundle.name}: ${missing.length} member slug(s) not in Firestore, skipped: ${missing.join(', ')}`);
    if (ambiguous.length) warnings.push(`${bundle.name}: slug(s) match more than one member, skipped: ${ambiguous.join(', ')}`);
    doc.memberIds = union(relationIds(before?.memberIds), resolved);

    // Images. Content-hashed paths: a file already at its path is not re-uploaded.
    const liveUrls = new Set(
      [...(Array.isArray(before?.image) ? before.image : []), ...(Array.isArray(before?.screenshots) ? before.screenshots : [])].map(
        (asset) => asset?.url,
      ),
    );
    const toMedia = (image, alt) => {
      const url = `projects/${id}/${image.fileName}`;
      if (!liveUrls.has(url)) uploads.push({ path: url, buffer: image.buffer, contentType: image.mimeType, source: image.source });
      return { url, alt, mimeType: image.mimeType, width: image.width, height: image.height };
    };
    const liveImages = Array.isArray(before?.image) ? before.image : [];
    if (bundle.logo) {
      const alt = json.imageAltText || `${doc.nonprofitName || doc.title} logo`;
      doc.image = [toMedia(bundle.logo, alt), ...liveImages.slice(1)];
      // The site reads the logo's alt text from imageAltText, not the image.
      if (!json.imageAltText) doc.imageAltText = alt;
    } else {
      doc.image = liveImages;
      if (!liveImages.length) warnings.push(`${bundle.name}: no logo in bundle and none live`);
    }
    if (bundle.screenshots.length) {
      doc.screenshots = bundle.screenshots.map((image, index) =>
        toMedia(image, bundle.screenshots.length > 1 ? `Screenshot ${index + 1} of ${doc.title}` : `Screenshot of ${doc.title}`),
      );
    } else if (!Array.isArray(doc.screenshots)) {
      doc.screenshots = [];
    }

    writes.set(`projects/${id}`, {
      collection: 'projects',
      id,
      before,
      after: doc,
      label: `${doc.title}${before ? ` (matched by ${matchedBy})` : ''}`,
    });

    // Reciprocal side: each linked member lists the project.
    for (const memberId of doc.memberIds) {
      const key = `members/${memberId}`;
      const existing = writes.get(key);
      const member = liveMemberById.get(memberId);
      if (!member) continue;
      if (!existing && relationIds(member.projectIds).includes(id)) continue;
      const write = existing ?? {
        collection: 'members',
        id: memberId,
        before: member,
        after: structuredClone(member),
        label: `${member.firstName ?? ''} ${member.lastName ?? ''}`.trim(),
        reciprocalOnly: true,
      };
      write.after.projectIds = union(relationIds(write.after.projectIds), [id]);
      writes.set(key, write);
    }
  }

  const changes = [...writes.values()]
    .map((write) => ({ ...write, fields: changedFields(write.before, write.after) }))
    .filter((write) => write.before === null || write.fields.length > 0);
  return { writes: changes, uploads, warnings };
};

// ---------------------------------------------------------------------------
// Reading and converting bundles.

const IGNORED_ENTRY = (name) => name.startsWith('__MACOSX/') || path.posix.basename(name).startsWith('.') || name.endsWith('/');

/** Unzips a bundle into `{ folder, files: Map<basename, Uint8Array> }`. */
export const unzipBundle = (zipBytes, label, unzipSync) => {
  const entries = Object.entries(unzipSync(zipBytes)).filter(([name]) => !IGNORED_ENTRY(name));
  const folders = new Set(entries.map(([name]) => (name.includes('/') ? name.split('/')[0] : '')));
  if (folders.size !== 1) throw new Error(`${label}: expected one top-level folder, found ${[...folders].map((f) => f || '(root)').join(', ')}`);
  const files = new Map();
  for (const [name, bytes] of entries) {
    const rest = name.split('/').slice(1).join('/') || name;
    if (rest.includes('/')) throw new Error(`${label}: unexpected nested file ${name}`);
    files.set(rest, bytes);
  }
  return { folder: [...folders][0], files };
};

const validateProject = (json, label) => {
  const problems = [];
  if (typeof json.title !== 'string' || !json.title.trim()) problems.push('title is required');
  if (typeof json.path !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(json.path)) problems.push('path must be a slug');
  if (json.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(json.startDate)) problems.push('startDate must be YYYY-MM-DD');
  if (json.memberIds !== undefined && !(Array.isArray(json.memberIds) && json.memberIds.every((id) => typeof id === 'string'))) {
    problems.push('memberIds must be an array of slugs');
  }
  for (const field of ['repoURL', 'hostedProjectURL']) {
    if (json[field] && !/^https:\/\//.test(json[field])) problems.push(`${field} must be an https URL`);
  }
  if (problems.length) throw new Error(`${label}/project.json: ${problems.join('; ')}`);
};

const convertImage = async (sharp, bytes, kind) => {
  const pipeline = sharp(Buffer.from(bytes)).rotate().toColourspace('srgb');
  const { data, info } = await (kind === 'logo'
    ? pipeline.resize({ width: LOGO_MAX, height: LOGO_MAX, fit: 'inside', withoutEnlargement: true }).webp(LOGO_WEBP)
    : pipeline.resize({ width: SCREENSHOT_MAX, height: SCREENSHOT_MAX, fit: 'inside', withoutEnlargement: true }).webp(SCREENSHOT_WEBP)
  ).toBuffer({ resolveWithObject: true });
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 12);
  return { fileName: `${kind}-${hash}.webp`, mimeType: 'image/webp', width: info.width, height: info.height, buffer: data };
};

const readBundle = async (zipFile, { sharp, unzipSync }) => {
  const label = path.basename(zipFile);
  const { files } = unzipBundle(new Uint8Array(await readFile(zipFile)), label, unzipSync);
  if (!files.has('project.json')) throw new Error(`${label}: no project.json`);
  const project = JSON.parse(Buffer.from(files.get('project.json')).toString('utf8'));
  validateProject(project, label);

  let logo = null;
  const screenshots = [];
  const report = [];
  for (const [name, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (name === 'project.json') continue;
    const base = name.replace(SOURCE_IMAGE, '');
    const index = /^screenshot[_-](\d+)$/i.exec(base)?.[1];
    if (!SOURCE_IMAGE.test(name) || (base.toLowerCase() !== 'logo' && index === undefined)) {
      throw new Error(`${label}: unexpected file ${name} (use logo.<ext> or screenshot-<i>.<ext>)`);
    }
    const kind = index === undefined ? 'logo' : 'screenshot';
    const image = { ...(await convertImage(sharp, bytes, kind)), source: `${label}:${name}` };
    report.push(`  ${name.padEnd(18)} ${(bytes.length / 1e3).toFixed(0).padStart(6)}KB -> ${(image.buffer.length / 1e3).toFixed(0).padStart(5)}KB webp ${image.width}x${image.height}`);
    if (kind === 'logo') {
      if (logo) throw new Error(`${label}: more than one logo`);
      logo = image;
    } else {
      if (screenshots.some((shot) => shot.index === Number(index))) throw new Error(`${label}: duplicate screenshot ${index}`);
      screenshots.push({ ...image, index: Number(index) });
    }
  }
  screenshots.sort((a, b) => a.index - b.index);

  // Keep the converted files for inspection.
  const outDir = path.join(CONVERTED_DIR, project.path);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  if (logo) await writeFile(path.join(outDir, 'logo.webp'), logo.buffer);
  for (const shot of screenshots) await writeFile(path.join(outDir, `screenshot-${shot.index}.webp`), shot.buffer);

  return { name: project.path, project, logo, screenshots, report };
};

const selectZips = async (dir, selection) => {
  const all = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith('.zip')).sort();
  if (selection.length === 0) return all.map((name) => path.join(dir, name));
  return selection.map((item) => {
    if (item.toLowerCase().endsWith('.zip')) return path.resolve(item);
    const name = all.find((zip) => zip.replace(/\.zip$/i, '') === item);
    if (!name) throw new Error(`No bundle ${item}.zip in ${dir}`);
    return path.join(dir, name);
  });
};

// ---------------------------------------------------------------------------
// CLI.

const preview = (value) => {
  const text = value === undefined ? '(unset)' : JSON.stringify(value);
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
};

const printPlan = ({ writes, uploads, warnings }) => {
  for (const upload of uploads) console.log(`UPLOAD ${upload.source} -> ${upload.path}`);
  for (const write of writes) {
    const action = write.before === null ? 'CREATE' : write.reciprocalOnly ? 'LINK  ' : 'UPDATE';
    console.log(`${action} ${write.collection}/${write.id}  ${write.label}`);
    if (write.reciprocalOnly) continue;
    for (const field of write.fields) {
      if (write.before === null) {
        console.log(`    ${field}: ${preview(write.after[field])}`);
      } else {
        console.log(`    ${field}: ${preview(write.before[field])}`);
        console.log(`    ${' '.repeat(field.length)}  -> ${preview(write.after[field])}`);
      }
    }
  }
  if (warnings.length) {
    console.log('');
    for (const warning of warnings) console.log(`warning: ${warning}`);
  }
};

const argValue = (flag) => {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : process.argv[index + 1] ?? null;
};

const positionalArgs = () => {
  const valued = new Set(['--dir', '--restore']);
  return process.argv.slice(2).filter((arg, i, args) => !arg.startsWith('--') && !valued.has(args[i - 1]));
};

const commitWrites = async (db, Timestamp, operations) => {
  for (let start = 0; start < operations.length; start += BATCH_SIZE) {
    const batch = db.batch();
    for (const { collection, id, data } of operations.slice(start, start + BATCH_SIZE)) {
      const ref = db.collection(collection).doc(id);
      if (data === null) batch.delete(ref);
      else batch.set(ref, decode(data, { Timestamp, db }));
    }
    await batch.commit();
  }
};

const push = async ({ db, bucket, Timestamp, DocumentReference, commit }) => {
  const sharp = loadFrontendModule('sharp');
  const { unzipSync } = loadFrontendModule('fflate');
  const dir = path.resolve(argValue('--dir') ?? path.join(REPO_ROOT, 'data/projects'));
  const zips = await selectZips(dir, positionalArgs());
  if (zips.length === 0) throw new Error(`No bundles in ${dir}`);

  const bundles = [];
  for (const zip of zips) {
    const bundle = await readBundle(zip, { sharp, unzipSync });
    console.log(`${path.basename(zip)} (${bundle.project.title})`);
    for (const line of bundle.report) console.log(line);
    bundles.push(bundle);
  }
  const paths = bundles.map((bundle) => bundle.name);
  if (new Set(paths).size !== paths.length) throw new Error('Two bundles share a path');
  console.log(`\nConverted images written to ${path.relative(REPO_ROOT, CONVERTED_DIR)}/ for review.\n`);

  const readCollection = async (name) =>
    (await db.collection(name).get()).docs.map((doc) => ({ id: doc.id, data: encode(doc.data(), { Timestamp, DocumentReference }) }));
  const [liveProjects, liveMembers] = await Promise.all([readCollection('projects'), readCollection('members')]);

  const plan = planBundles({ bundles, liveProjects, liveMembers });
  printPlan(plan);

  if (plan.writes.length === 0 && plan.uploads.length === 0) {
    console.log('\nNothing to write.');
    return;
  }
  if (!commit) {
    console.log(`\n${plan.writes.length} document(s) would be written and ${plan.uploads.length} image(s) uploaded. Re-run with --commit to apply.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(BACKUP_DIR, `${stamp}.json`);
  await mkdir(BACKUP_DIR, { recursive: true });
  const backup = {
    project: PROJECT_ID,
    takenAt: new Date().toISOString(),
    documents: plan.writes.map(({ collection, id, before }) => ({ collection, id, before })),
  };
  await writeFile(backupFile, `${JSON.stringify(backup, null, 2)}\n`);
  console.log(`\nBacked up ${backup.documents.length} document(s) to ${backupFile}`);

  // Upload first, so no document ever points at a missing file.
  for (const upload of plan.uploads) {
    await bucket.file(upload.path).save(upload.buffer, {
      contentType: upload.contentType,
      resumable: false,
      metadata: { cacheControl: 'public, max-age=31536000, immutable' },
    });
  }
  if (plan.uploads.length) console.log(`Uploaded ${plan.uploads.length} image(s) to ${bucket.name}.`);

  await commitWrites(db, Timestamp, plan.writes.map(({ collection, id, after }) => ({ collection, id, data: after })));
  console.log(`Wrote ${plan.writes.length} document(s).`);
  console.log(`Undo with: node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} --restore ${backupFile} --commit`);
};

const restore = async ({ db, Timestamp, commit }, file) => {
  const backup = JSON.parse(await readFile(file, 'utf8'));
  if (backup.project !== PROJECT_ID) throw new Error(`Backup is for ${backup.project}, but this run targets ${PROJECT_ID}`);
  for (const { collection, id, before } of backup.documents) {
    if (!COLLECTIONS.has(collection)) throw new Error(`Refusing to restore unexpected collection: ${collection}`);
    console.log(`${before === null ? 'DELETE ' : 'RESTORE'} ${collection}/${id}`);
  }
  if (!commit) {
    console.log(`\n${backup.documents.length} document(s) would be restored. Re-run with --commit to apply.`);
    return;
  }
  await commitWrites(db, Timestamp, backup.documents.map(({ collection, id, before }) => ({ collection, id, data: before })));
  console.log(`\nRestored ${backup.documents.length} document(s) from ${file}`);
};

const main = async () => {
  const commit = process.argv.includes('--commit');
  const { initializeApp, applicationDefault, getFirestore, getStorage, Timestamp, DocumentReference } = loadAdmin();
  initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID, storageBucket: STORAGE_BUCKET });
  const db = getFirestore();

  console.log(`project: ${PROJECT_ID}`);
  console.log(commit ? 'mode:    COMMIT (writes to Firestore and Storage)\n' : 'mode:    dry run (no writes)\n');

  const restoreFile = argValue('--restore');
  if (restoreFile) return restore({ db, Timestamp, commit }, path.resolve(restoreFile));
  return push({ db, bucket: getStorage().bucket(), Timestamp, DocumentReference, commit });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
