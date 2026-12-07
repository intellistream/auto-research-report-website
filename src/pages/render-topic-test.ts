import { prerenderToNodeStream } from "react-dom/static";
import type { ReactNode } from "react";

export async function renderLazyMarkup(node: ReactNode) {
  const { prelude } = await prerenderToNodeStream(node);
  const decoder = new TextDecoder();
  let markup = "";
  for await (const chunk of prelude as unknown as AsyncIterable<Uint8Array>) {
    markup += decoder.decode(chunk, { stream: true });
  }
  // Keep the markup assertions comparable to renderToStaticMarkup.
  return (markup + decoder.decode()).replaceAll("<!-- -->", "");
}
