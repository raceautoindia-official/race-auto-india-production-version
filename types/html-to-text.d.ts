// Minimal typings for html-to-text (the package ships no TypeScript types).
declare module "html-to-text" {
  export function convert(html: string, options?: Record<string, unknown>): string;
}
