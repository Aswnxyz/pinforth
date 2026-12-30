// Used by both the embedded script and the API. Keep this module browser-safe.
export const WIDGET_PAGE_URL_LIMIT = 2048;
export const WIDGET_SELECTOR_LIMIT = 1000;

// Only positions in the light DOM, with no attribute values or page text.
export const isWidgetStructuralSelector = (value: string) =>
  /^:root(?: > :nth-child\([1-9][0-9]*\))+$/.test(value);

const TAGS = new Set(
  "a article aside audio b blockquote button canvas caption code dd details dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr i iframe img input label legend li main menu nav ol option output p picture pre section select small span strong summary svg table tbody td textarea tfoot th thead time tr ul video".split(" "),
);

export function widgetElementTag(value: string): string {
  const tag = value.toLowerCase();
  return TAGS.has(tag) ? tag : "element";
}

export function sanitizeWidgetPageUrl(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const address = url.origin + url.pathname;
    return address.length <= WIDGET_PAGE_URL_LIMIT ? address : url.origin + "/";
  } catch {
    return null;
  }
}
