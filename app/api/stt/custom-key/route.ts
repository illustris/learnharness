import { customSttKeyGet, customSttKeyMutation, withUser } from "@/src/server";

export const dynamic = "force-dynamic";

export const GET = withUser(customSttKeyGet);
export const PUT = withUser(customSttKeyMutation);
export const DELETE = withUser(customSttKeyMutation);
