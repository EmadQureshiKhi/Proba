import { useMemo, type ReactNode } from "react";
import { RouterProvider, createBrowserRouter } from "react-router";
import { StreamProvider } from "../api/stream";
import { AuthProvider, useAuth } from "../auth/AuthProvider";
import type { PasskeyApi } from "../auth/ceremony";
import type { WalletFactory } from "../wallet/create";
import { WalletProvider } from "../wallet/WalletProvider";
import { ToastProvider } from "../ui/Toast";
import { routes } from "./routes";

function SignedInStream({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  return <StreamProvider enabled={status === "signed_in"}>{children}</StreamProvider>;
}

export function App({ walletFactory, passkeys }: { walletFactory: WalletFactory; passkeys: PasskeyApi }) {
  const router = useMemo(() => createBrowserRouter(routes), []);
  return (
    <WalletProvider factory={walletFactory}>
      <AuthProvider passkeys={passkeys}>
        <SignedInStream>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </SignedInStream>
      </AuthProvider>
    </WalletProvider>
  );
}
