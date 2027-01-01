import "@/style.css";
import { i18n } from "@/i18n";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { expect, test, vi } from "vitest";
import { WebToolsSection } from "./web-tools-section";

test.each([true, false])(
  "trusted private hosts are editable for managers only: %s",
  async (can) => {
    await i18n.changeLanguage("en");
    await render(
      <WebToolsSection
        config={{ enabled: true, trustedPrivateHosts: ["nas.home.arpa"] }}
        searchApiKey=""
        imageApiKey=""
        rendererApiKey=""
        canManageTrustedHosts={can}
        onSearchApiKeyChange={vi.fn()}
        onImageApiKeyChange={vi.fn()}
        onRendererApiKeyChange={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );
    const hosts = page.getByLabelText(i18n.t("aiSettings:webTools.trustedPrivateHosts"));
    await expect.element(hosts).toHaveValue("nas.home.arpa");
    const note = page.getByText(i18n.t("aiSettings:webTools.trustedPrivateHostsReadOnly"));
    if (can) {
      await expect.element(hosts).toBeEnabled();
      await expect.element(note).not.toBeInTheDocument();
    } else {
      await expect.element(hosts).toBeDisabled();
      await expect.element(note).toBeVisible();
    }
  },
);
