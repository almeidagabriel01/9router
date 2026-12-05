import { NextResponse } from "next/server";
import { getProviderConnections, validateApiKey } from "@/lib/localDb";
import { extractClientApiKey } from "@/sse/services/keyAccess.js";
import { describeLoad } from "@/sse/services/accountBalancer.js";

export const dynamic = "force-dynamic";

// Active agents (in-flight requests) and usage per account. Always needs a valid API key.
export async function GET(request) {
  const key = extractClientApiKey(request);
  if (!key || !(await validateApiKey(key))) {
    return NextResponse.json({ error: "API key required" }, { status: 401 });
  }
  const connections = await getProviderConnections({ isActive: true });
  return NextResponse.json({ accounts: await describeLoad(connections) });
}
