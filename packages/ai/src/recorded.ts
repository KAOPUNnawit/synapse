import { z } from 'zod';
import { PRESETS, type Roles } from './catalog.ts';
import { type BrowseRequest, type Gateway, type GenerateRequest, OpenedPage } from './gateway.ts';

/** A recorded reply, or a function that builds one from the request (for calls made once per Claim). */
export type Reply = unknown;
export type Replies = Record<string, Reply[] | ((request: GenerateRequest<unknown>) => Reply)>;

export type RecordedGateway = Required<Gateway> & { calls: GenerateRequest<unknown>[]; browsed: BrowseRequest[] };

/**
 * The one test seam: pipelines run against recorded model replies, deterministic and free.
 * Each reply must still pass the request's schema, so a recording that drifts from the schema fails loudly.
 */
export function recordedGateway(replies: Replies, roles: Roles = PRESETS[0]!.roles): RecordedGateway {
  const queues = new Map(Object.entries(replies).map(([task, reply]) => [task, Array.isArray(reply) ? [...reply] : reply]));
  const calls: GenerateRequest<unknown>[] = [];
  const browsed: BrowseRequest[] = [];
  const next = (request: GenerateRequest<unknown>): Reply => {
    const source = queues.get(request.task);
    if (typeof source === 'function') return source(request);
    if (source && source.length > 0) return source.shift();
    throw new Error(`No recorded reply left for task "${request.task}"`);
  };
  return {
    calls,
    browsed,
    async generate(request) {
      calls.push(request as GenerateRequest<unknown>);
      return { data: request.schema.parse(next(request as GenerateRequest<unknown>)), model: roles[request.role], usage: { input: 0, output: 0 } };
    },
    /** A recorded browse is the list of pages the web tool returned. */
    async browse(request) {
      browsed.push(request);
      return { data: z.array(OpenedPage).parse(next(request as GenerateRequest<unknown>)), model: roles[request.role], usage: { input: 0, output: 0 } };
    },
  };
}
