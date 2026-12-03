import { describe, expect, it } from "vite-plus/test";

import { settingsNavGroups } from "~/components/settings/settingsSearch";

const paths = (groups: ReturnType<typeof settingsNavGroups>) =>
  groups.flatMap((group) => group.paths);

describe("Settings > Factory in the sidebar", () => {
  it("is absent while the factory is off, as upstream has it", () => {
    for (const secrets of [false, true]) {
      expect(paths(settingsNavGroups(secrets))).not.toContain("/settings/factory");
      expect(paths(settingsNavGroups(secrets, false))).toEqual(paths(settingsNavGroups(secrets)));
    }
  });

  it("is listed after Projects while the factory is on, and nothing else changes", () => {
    for (const secrets of [false, true]) {
      const on = paths(settingsNavGroups(secrets, true));
      expect(on.filter((path) => path !== "/settings/factory")).toEqual(
        paths(settingsNavGroups(secrets)),
      );
      expect(on[on.indexOf("/settings/projects") + 1]).toBe("/settings/factory");
    }
  });
});
