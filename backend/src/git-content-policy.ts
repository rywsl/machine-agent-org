/** Check every path component and the decoded contents before publishing a managed Git edit. */
export const restrictedPath = /(?:^|\/)(?:\.env(?:\..*)?|\.ssh|\.git|\.npmrc|credentials(?:\.json)?|cookies?(?:\.json)?|[^/]+\.(?:pem|key|pfx))$/i;
export const secretContent = /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|access_token|api_key|authorization)["']?\s*[:=]\s*["']?[^\s$\x7b]{6}|https?:\/\/[^/\s]+:[^/\s]+@/i;
