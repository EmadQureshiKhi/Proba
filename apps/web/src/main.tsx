import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/layout.css";
import "./styles/pages.css";
import "./styles/landing.css";
import "./styles/builder.css";
import "./styles/tester.css";
import "./styles/market.css";
import { App } from "./app/App";
import { loadPasskeyApi } from "./auth/ceremony";
import { loadWalletFactory } from "./wallet/create";

async function boot() {
  // Mock mode (VITE_PROBA_MOCK=1) swaps the API, wallet and passkeys for in-tab simulations.
  // The condition is static, so production builds drop this import entirely.
  if (import.meta.env.VITE_PROBA_MOCK === "1") {
    const { installMock } = await import("./mock/install");
    await installMock();
  }
  const [walletFactory, passkeys] = await Promise.all([loadWalletFactory(), loadPasskeyApi()]);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App walletFactory={walletFactory} passkeys={passkeys} />
    </StrictMode>,
  );
}

void boot();
