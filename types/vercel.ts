// The request/response shapes Vercel's Node runtime passes to api/* handlers.
// Copied from @vercel/node, which we imported only for these two types and
// which pulled in most of this repo's npm audit findings (REA-3).

import type { IncomingMessage, ServerResponse } from 'node:http';

export type VercelRequest = IncomingMessage & {
  query: { [key: string]: string | string[] };
  cookies: { [key: string]: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
};

export type VercelResponse = ServerResponse & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send: (body: any) => VercelResponse;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: (jsonBody: any) => VercelResponse;
  status: (statusCode: number) => VercelResponse;
  redirect: (statusOrUrl: string | number, url?: string) => VercelResponse;
};
