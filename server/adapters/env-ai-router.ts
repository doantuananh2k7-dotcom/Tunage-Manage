import { MultiProviderAiRouter } from "../domain/aiRouter";

export function createEnvAiChatRouter(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MultiProviderAiRouter {
  return new MultiProviderAiRouter({ env });
}
