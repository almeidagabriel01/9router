import { denied, orcaStatus, patchBody, reply } from "@/lib/orcaApi.js";
import { updateRoutingSettings } from "@/lib/routingSettings.js";

export const dynamic = "force-dynamic";

export async function PATCH(request) {
  const no = await denied(request);
  if (no) return no;
  const body = await patchBody(request, ["autoModel", "strategy"]);
  const badAuto = body && "autoModel" in body && typeof body.autoModel !== "boolean";
  const badStrategy = body && "strategy" in body && !["spread", "drain"].includes(body.strategy);
  if (!body || badAuto || badStrategy) return reply({ error: 'Send {"autoModel"?: boolean, "strategy"?: "spread"|"drain"}' }, 400);
  const patch = {};
  if ("autoModel" in body) patch.autoModel = body.autoModel;
  if ("strategy" in body) Object.assign(patch, { distribution: body.strategy === "spread", drain: body.strategy === "drain" });
  await updateRoutingSettings(patch);
  return reply(await orcaStatus());
}
