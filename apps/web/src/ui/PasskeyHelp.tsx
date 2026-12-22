import { useNavigate } from "react-router";
import { useAuth } from "../auth/AuthProvider";
import { OTHER_NETWORK_URL } from "../lib/network";
import { Icon } from "./Icon";
import { Banner } from "./States";

/** Where a passkey with the PRF extension comes from: the feature that lets a passkey derive the wallet's keys. */
function PrfSteps() {
  return (
    <ol className="prf-steps">
      <li>
        <strong>Chrome or Edge:</strong> when the browser asks where to save the passkey, choose Google Password Manager, or use an Android phone by scanning the QR code. Windows Hello has it on Windows 11 with the February 2026 update or later, in a current Chrome.
      </li>
      <li>
        <strong>iPhone, iPad or Mac:</strong> iCloud Keychain passkeys offer it from iOS 18.4 and macOS 15.4, in Safari or Chrome.
      </li>
      <li>
        <strong>Security key:</strong> a key with the hmac-secret extension, such as a current YubiKey, works in any of these browsers.
      </li>
    </ol>
  );
}

function StartAgain() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  return (
    <button type="button" className="btn btn-sm" onClick={() => void signOut().then(() => navigate("/signup"))}>
      <Icon name="refresh" size={16} />
      Sign out and sign up again
    </button>
  );
}

/** Mainnet, at sign-up: the passkey just made cannot hold a wallet, so Proba made no account with it. */
export function NoWalletPasskey() {
  return (
    <Banner tone="warn" icon="key" title="That passkey can't hold a mainnet wallet">
      <p>On mainnet your wallet's keys come from your passkey, so clearing this browser never loses real CKB. The one you just made does not offer that (the WebAuthn PRF extension), so Proba made no account with it. If your device still lists it, you can delete it.</p>
      <p className="strong prf-lead">Continue again below and save the passkey somewhere that has it:</p>
      <PrfSteps />
      {OTHER_NETWORK_URL ? (
        <div className="row prf-actions">
          <a className="btn btn-ghost btn-sm" href={`${OTHER_NETWORK_URL}/signup`}>
            Try Proba on testnet
          </a>
        </div>
      ) : null}
    </Banner>
  );
}

/**
 * A passkey without PRF cannot derive wallet keys. On mainnet no wallet is made at all (real CKB must never depend on
 * this browser's storage); on testnet Proba keeps a wallet key in this browser and says what that costs.
 */
export function NoPrfHelp({ mainnet }: { mainnet: boolean }) {
  if (mainnet)
    return (
      <Banner tone="warn" icon="key" title="This passkey can't hold a mainnet wallet yet">
        <p>
          On mainnet your wallet's keys come from your passkey, so clearing this browser never loses real CKB and only your passkey can open the backup of your channel. Your passkey did not offer the feature this needs (the WebAuthn PRF extension), so no wallet was made and nothing is at risk.
        </p>
        <p className="strong prf-lead">To fix it, sign up again with a passkey that has it:</p>
        <PrfSteps />
        <div className="row prf-actions">
          <StartAgain />
          {OTHER_NETWORK_URL ? (
            <a className="btn btn-ghost btn-sm" href={OTHER_NETWORK_URL}>
              Try Proba on testnet
            </a>
          ) : null}
        </div>
      </Banner>
    );
  return (
    <Banner tone="warn" icon="key" title="Your wallet key is kept in this browser">
      <p>
        Your passkey did not offer the feature Proba uses to derive wallet keys (the WebAuthn PRF extension), so Proba made a wallet key and stored it in this browser only. It works for testing, but clearing this browser's data loses the key and anything in the wallet, and your channel cannot be backed up for recovery.
      </p>
      <p className="strong prf-lead">For a wallet your passkey can always bring back, sign up again with a passkey that has it:</p>
      <PrfSteps />
      <div className="row prf-actions">
        <StartAgain />
      </div>
    </Banner>
  );
}
