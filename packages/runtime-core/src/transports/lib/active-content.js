// Stored files served inline (saved web pages, uploads, shares) must never
// render as the Canvas app's origin: HTML, SVG and XML can carry script.
// `CSP: sandbox` gives them an opaque origin with scripts, forms and popups
// off; images, styles and fonts still load, so pages look as saved.

const ACTIVE_CONTENT_TYPE = /^\s*(text\/html|application\/xhtml\+xml|image\/svg\+xml|(text|application)\/([\w.+-]+\+)?xml)\b/i;

/** Set the sandbox policy when `mime` is a type a browser would run. */
export function sandboxActiveContent(reply, mime) {
  if (ACTIVE_CONTENT_TYPE.test(String(mime || ''))) reply.header('Content-Security-Policy', 'sandbox');
}
