import type { EnvironmentId } from "@t3tools/contracts";

import { useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds } from "../../state/environments";

/** The connected environments whose server has the Software Factory turned on in Labs. */
export function useFactoryEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  const connectedIds = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  return connectedIds.filter((id) => configs.get(id)?.settings.factoryEnabled === true);
}
