import { querySpecSchema, candidateSpecSchema } from '@augmentd-labs/canvas-synapsd/src/query/schema.js';

export const timezoneSchema = {
  type: 'string', minLength: 1,
  description: 'IANA timezone for YYYY-MM-DD calendar dates, e.g. Europe/Bratislava. Defaults to UTC. Explicit timestamp offsets are preserved.',
};

export const dateHelp = 'YYYY-MM-DD bounds include the whole day in timezone (default UTC). For precise bounds use inclusive ISO timestamps, e.g. t:content:2026-12-01T00:00:00+01:00..2026-12-08T23:59:59+01:00.';

export const documentQuerySchema = {
  ...querySpecSchema,
  not: { required: ['query', 'lines'] },
  dependencies: { op: ['lines'] },
  properties: {
    ...querySpecSchema.properties,
    timezone: timezoneSchema,
    filters: { ...querySpecSchema.properties.filters, description: querySpecSchema.properties.filters.description + ' ' + dateHelp },
    attachmentEmailDate: {
      type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}(\\.\\.\\d{4}-\\d{2}-\\d{2})?$',
      description: 'Select attachments via includes from any accessible email dated on this day or inclusive range, e.g. 2026-12-01..2026-12-08. Uses parent content time (sent date preferred), in timezone. Directory, filters and sorting apply to the files. Omit t:content on undated files.',
    },
    applyCanvasQuerySpec: { type: 'boolean', description: 'Apply saved canvas filters (default true) when selecting a canvas path.' },
    lines: {
      type: 'array', minItems: 1, maxItems: 16,
      description: 'Independent candidate specs and optional text refinement chains. Each line ANDs with the shared spec; op combines the resulting sets.',
      items: {
        ...candidateSpecSchema,
        properties: {
          ...candidateSpecSchema.properties,
          queries: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1 }, description: 'Text queries narrow sequentially; the last ranks survivors.' },
        },
      },
    },
    op: { type: 'string', enum: ['or', 'and'], description: 'Combine compound lines by union (default) or intersection.' },
  },
};
