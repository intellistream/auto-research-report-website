import type { Browser } from "playwright-core";
import type { IncomingMessage, ServerResponse } from "node:http";

type SyntheticApi = (request: IncomingMessage, response: ServerResponse, pathname: string) => Promise<void>;
export function openReader(web?: string, api?: SyntheticApi): Promise<{
  browser: Browser;
  base: string;
  csp: string;
  close: () => Promise<void>;
}>;
