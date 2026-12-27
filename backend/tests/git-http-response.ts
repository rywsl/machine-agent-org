/** Produce the media type required for the matching Smart HTTP exchange. */
export function gitHttpResponse(url: string, body: Uint8Array): Response {
  const parsed = new URL(url);
  const discovery = parsed.searchParams.get("service");
  const service = discovery ?? parsed.pathname.split("/").at(-1);
  if (service !== "git-upload-pack" && service !== "git-receive-pack") throw new Error("unexpected Git exchange");
  const contentType = "application/x-" + service + (discovery ? "-advertisement" : "-result");
  return new Response(Buffer.from(body), { headers: { "content-type": contentType } });
}
