// The complete HTML and gateway rules of the listener entrance. The builder,
// the local packer and the verifier must all render the same bytes.
import {
  listenerContentSecurityPolicy,
  type ListenerEntranceConfig,
} from "../../src/listener/model.ts";
import { paths } from "../../src/model.ts";

export const LISTENER_REDIRECTS =
  "# Subdomain and DNSLink gateway fallback.\n/* /not-found/index.html 404\n";

function escapeText(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttribute(value: string) {
  return escapeText(value).replace(/"/g, "&quot;");
}

function listenerDocumentHtml(input: {
  readonly config: ListenerEntranceConfig;
  readonly policy: string;
  readonly title: string;
  readonly page: "community" | "not-found";
  readonly indexable: boolean;
}): string {
  const canonicalUrl = `${input.config.canonicalOrigin}/`;
  const configJson = JSON.stringify(input.config).replace(/</g, "\\u003c");
  const metaRows = input.indexable
    ? [
        `<link rel="canonical" href="${escapeAttribute(canonicalUrl)}">`,
        `<meta property="og:type" content="website">`,
        `<meta property="og:title" content="${escapeAttribute(input.title)}">`,
        `<meta property="og:url" content="${escapeAttribute(canonicalUrl)}">`,
      ]
    : [`<meta name="robots" content="noindex">`];
  return [
    "<!doctype html>",
    `<html lang="en" dir="ltr" class="dark">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`,
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(input.policy)}">`,
    `<meta name="referrer" content="no-referrer">`,
    `<title>${escapeText(input.title)}</title>`,
    ...metaRows,
    `<script id="pirate-listener-config" type="application/json">${configJson}</script>`,
    `<script type="module" src="${paths.boot}"></script>`,
    "</head>",
    `<body data-page="${input.page}">`,
    `<div id="app"></div>`,
    `<noscript><p>JavaScript is required to load live community posts from ${escapeText(input.config.canonicalOrigin)}.</p></noscript>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function listenerDocuments(
  config: ListenerEntranceConfig,
  siteTitle?: string,
) {
  const policy = listenerContentSecurityPolicy(config.canonicalOrigin);
  const host = new URL(config.canonicalOrigin).host;
  return {
    policy,
    index: listenerDocumentHtml({
      config,
      policy,
      title: siteTitle ?? host,
      page: "community",
      indexable: true,
    }),
    notFound: listenerDocumentHtml({
      config,
      policy,
      title: `Page not found · ${host}`,
      page: "not-found",
      indexable: false,
    }),
  };
}
