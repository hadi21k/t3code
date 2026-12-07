import { createFileRoute } from "@tanstack/react-router";

import { readFactoryBoardSearch } from "../components/factory/factoryBoard.logic";
import { FactoryObjectivePage } from "../components/factory/FactoryObjectivePage";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/objectives/$number")({
  validateSearch: readFactoryBoardSearch,
  component: FactoryObjectivePage,
});
