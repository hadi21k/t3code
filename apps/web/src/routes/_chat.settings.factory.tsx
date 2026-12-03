import { createFileRoute } from "@tanstack/react-router";

import { FactorySettings } from "../components/factory/FactorySetupPage";

export const Route = createFileRoute("/_chat/settings/factory")({
  component: FactorySettings,
});
