import { getCodexQuota } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const refreshParam = new URL(request.url).searchParams.get("refresh");
	const refresh = refreshParam === "1" || refreshParam === "true";
	const result = await getCodexQuota({ refresh });
	return Response.json(result, {
		headers: { "Cache-Control": "no-store" },
	});
}
