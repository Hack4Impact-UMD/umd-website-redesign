import { applicationStatusProperty, applyCommonProperties, requireOpenApplicationDeadline } from './applyShared';
import { buildContentCollection } from './shared';

export const contentApplyStudentCollection = buildContentCollection({
  id: 'content_apply_student',
  name: 'Content: Apply Student',
  optionalPayloadPaths: [
    'applicationStatus.applicationUrl',
    'applicationStatus.closesAt',
    'timeline.description',
  ],
  validatePayload: requireOpenApplicationDeadline,
  payloadProperties: {
    ...applyCommonProperties('content_apply_student'),
    applicationStatus: {
      ...applicationStatusProperty,
      properties: {
        ...applicationStatusProperty.properties,
        closesAt: {
          dataType: 'date' as const,
          mode: 'date_time' as const,
          name: 'Applications close at',
          description:
            'Required while applications are open. The site closes the application at this moment even if the state is still Open. Entered in your browser\'s time zone.',
        },
      },
    },
    roles: { dataType: 'array', name: 'Roles', of: { dataType: 'map', name: 'Role', properties: {
      title: { dataType: 'string', name: 'Title' },
      description: { dataType: 'string', name: 'Description', multiline: true },
      icon: { dataType: 'string', name: 'Icon' },
    } } },
  },
});
