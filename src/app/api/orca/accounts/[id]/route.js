import { denied, orcaStatus, patchBody, reply, ORCA_PROVIDERS } from "@/lib/orcaApi.js";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";

export const dynamic = "force-dynamic";

export async function PATCH(request, { params }) {
  const no = await denied(request);
  if (no) return no;
  const body = await patchBody(request, ["active"]);
  if (typeof body?.active !== "boolean") return reply({ error: 'Send {"active": boolean}' }, 400);
  const { id } = await params;
  const connection = await getProviderConnectionById(id);
  if (!connection || !ORCA_PROVIDERS.includes(connection.provider)) return reply({ error: "Unknown account" }, 404);
  await updateProviderConnection(id, { isActive: body.active });
  return reply(await orcaStatus());
}
