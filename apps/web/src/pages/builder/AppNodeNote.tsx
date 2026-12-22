import type { AppNodeDto } from "@proba/shared";
import { useEffect, useState } from "react";
import { campaigns } from "../../api/endpoints";
import { NET } from "../../lib/network";
import { Banner } from "../../ui/States";

const NODE_KEY = /^(0x)?(02|03)[0-9a-f]{64}$/;

/** Says, while the builder is still editing, how a payment step will work with this node, or that it cannot. */
export function AppNodeNote({ pubkey, onSampleShop }: { pubkey: string; onSampleShop: (v: boolean) => void }) {
  const key = pubkey.trim().toLowerCase();
  const valid = NODE_KEY.test(key);
  const [node, setNode] = useState<{ key: string; dto: AppNodeDto } | null>(null);
  useEffect(() => {
    if (!valid) return;
    let on = true;
    const t = setTimeout(() => {
      // The note is advice: when the check itself fails there is nothing to warn about.
      campaigns.appNode(key).then((dto) => on && setNode({ key, dto }), () => undefined);
    }, 300);
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, [key, valid]);
  const sampleShop = valid && node?.key === key && node.dto.sampleMerchant;
  useEffect(() => onSampleShop(sampleShop), [sampleShop, onSampleShop]);
  if (!valid || node?.key !== key) return null;
  const n = node.dto;
  if (n.sampleMerchant) {
    return (
      <Banner tone="info" icon="shield" title="This is Proba's sample shop">
        Testers get its invoice inside the step and pay it in one tap. Use your own app's node to test your own app.
      </Banner>
    );
  }
  const reachable = n.hubChannel || n.publicChannels > 0;
  return (
    <>
      <Banner tone="info" icon="receipt" title="Testers pay the invoice your app shows them">
        They paste your app's invoice into the step, then pay it from their Proba wallet or paste the preimage from your app. Your app has to show the full invoice, and the preimage after a payment made inside it.
      </Banner>
      {n.announced !== null && !reachable ? (
        <Banner tone="warn" title={n.announced ? "This node has no public channel" : `Fiber ${NET.label.toLowerCase()} does not know this node`}>
          {n.announced
            ? "Payments from testers' wallets cannot reach it until it opens a public channel. Payments made inside your app still count."
            : `Check the key, and that the node runs on ${NET.label.toLowerCase()} with a public channel. Without one, testers' wallets cannot pay it; payments made inside your app still count.`}
        </Banner>
      ) : null}
    </>
  );
}
