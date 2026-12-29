import { denied, orcaStatus, reply } from "@/lib/orcaApi.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  return (await denied(request)) || reply(await orcaStatus());
}
