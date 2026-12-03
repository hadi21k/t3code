import { createFileRoute } from "@tanstack/react-router";

import { readFactoryBoardSearch } from "../components/factory/factoryBoard.logic";
import { FactorySetupRedirect } from "../components/factory/FactorySetupPage";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/setup")({
  validateSearch: readFactoryBoardSearch,
  component: FactorySetupRedirect,
});
