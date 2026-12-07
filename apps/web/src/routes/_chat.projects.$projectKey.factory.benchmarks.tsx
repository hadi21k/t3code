import { createFileRoute } from "@tanstack/react-router";

import { readFactoryBenchSearch } from "../components/factory/factoryBench.logic";
import { FactoryBenchmarksPage } from "../components/factory/FactoryBenchmarksPage";

export const Route = createFileRoute("/_chat/projects/$projectKey/factory/benchmarks")({
  validateSearch: readFactoryBenchSearch,
  component: FactoryBenchmarksRoute,
});

function FactoryBenchmarksRoute() {
  const { bench } = Route.useSearch();
  return <FactoryBenchmarksPage benchId={bench ?? null} />;
}
