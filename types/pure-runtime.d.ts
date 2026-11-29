// Web-platform globals available in every runtime Lanekeeper's pure packages target (Node ≥ 22, Bun,
// Cloudflare Workers, browsers). Declared here instead of pulling in DOM or Node typings, so the compiler
// rejects any other host API.
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
