import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { BrowserWallet } from "@meshsdk/core";
import {
  ada, campaignHistory, chainTime, checkWallet, connect, current, date, discover, entitlement,
  hashPattern, message, payout, short, tip, txConfirmation, type Campaign, type Position, type Wallet,
} from "./chain";
import { activate, approve, create, deposit, importApproval, positionAction, type Draft } from "./actions";
import { ActionForm, Field, Metrics, Review, TxLink } from "./ui";
import "./style.css";

type Snapshot = Awaited<ReturnType<typeof discover>>;
type History = Awaited<ReturnType<typeof campaignHistory>>;
type Tracking = { hash: string; campaignId: string; until: number; status: "submitted" | "pending" | "confirmed" | "failed"; note?: string };

const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
const campaignHref = (id: string) => `#campaign/${id}`;
const getPage = () => location.hash.slice(1);
const stateName = (campaign: Campaign, now: bigint) => {
  const { terms, status } = campaign.datum;
  if (status.kind === "accelerated") return "Accelerated";
  if (status.kind === "pendingExit") return now < status.deadline ? "Exit window" : "Awaiting activation";
  return now < terms.fundingClose ? "Funding open" : now >= terms.vestingEnd ? "Matured" : "Original vesting";
};

function CampaignList({ snapshot, now }: { snapshot: Snapshot | null; now: bigint }) {
  if (!snapshot) return <div className="panel empty"><h2>Campaigns unavailable</h2><p>Connect to the Preprod indexer to discover authenticated campaigns.</p></div>;
  if (!snapshot.campaigns.length) return <div className="panel empty">
    <h2>No campaigns found</h2><p>There are no indexed campaign configurations for this validator on Preprod.</p>
    <a className="button primary" href="#create">Create a campaign</a>
  </div>;
  return <section className="panel directory">
    <div className="section-head"><div><p className="eyebrow">Directory</p><h2>Indexed campaigns</h2></div>
      <span className="count">{snapshot.campaigns.length} found</span></div>
    <ul role="list">
      {snapshot.campaigns.map((campaign) => {
        const active = snapshot.positions.filter(({ datum }) => datum.campaignId === campaign.datum.id);
        return <li key={campaign.datum.id}>
          <div><a href={campaignHref(campaign.datum.id)} aria-label={`Open campaign ${campaign.datum.id}`}>{short(campaign.datum.id)}</a>
            <small>Founder <code>{short(campaign.datum.terms.founder)}</code></small></div>
          <div className="directory-amount"><strong>{ada(sum(active.map(({ datum }) => datum.principal - datum.claimed)))}</strong>
            <small>Locked principal</small></div>
          <span className={`badge ${campaign.datum.status.kind === "pendingExit" ? "amber" : ""}`}>{stateName(campaign, now)}</span>
        </li>;
      })}
    </ul>
  </section>;
}

function CreateCampaign({ wallet, prepare }: { wallet: Wallet | null; prepare: (task: Promise<Draft>) => Promise<void> }) {
  return <section className="panel form-panel">
    {!wallet && <p className="notice">Connect the founder’s Preprod wallet to prepare a campaign.</p>}
    <ActionForm title="Set immutable terms" action="Review campaign transaction" disabled={!wallet}
      prepare={(data) => prepare(create(wallet!, data))}>
      <Field name="founder" label="Founder payout address" defaultValue={wallet?.address} required
        help="Use a payment address controlled by the signing wallet. The contract stores only its payment key hash; payouts use the corresponding enterprise address." />
      <fieldset><legend>Original schedule · local time</legend>
        <Field name="close" label="Funding closes" type="datetime-local" required />
        <Field name="start" label="Vesting starts" type="datetime-local" required />
        <Field name="end" label="Vesting ends" type="datetime-local" required />
      </fieldset>
      <fieldset><legend>Acceleration approval</legend>
        <Field name="voters" label="Eligible voter payment keys" multiline required
          help="Enter up to 16 distinct key hashes or testnet payment addresses, separated by spaces, commas or line breaks." />
        <Field name="quorum" label="Required signers" type="number" min={1} max={16} defaultValue="1" required />
        <Field name="duration" label="Protected exit window (seconds)" type="number" min={10} defaultValue="3600" required
          help="Fixed once created. The 10-second protocol minimum is too short for most users to respond." />
      </fieldset>
      <Field name="config" label="Config output ADA" defaultValue="5" inputMode="decimal" required
        help="Remains in the campaign config; it is separate from principal and cannot be withdrawn through this protocol." />
    </ActionForm>
  </section>;
}

type Prepare = (task: Promise<Draft>) => Promise<void>;

function PositionCard({ campaign, position, now, wallet, prepare }: {
  campaign: Campaign; position: Position; now: bigint; wallet: Wallet | null; prepare: Prepare;
}) {
  const { terms, status } = campaign.datum;
  const { datum } = position;
  const owns = Boolean(wallet?.keys.has(datum.investor));
  const founder = Boolean(wallet?.keys.has(terms.founder));
  const values = entitlement(campaign.datum, datum, now);
  const exit = status.kind === "pendingExit" && now >= status.snapshot && now + 4_000n < status.deadline;
  const settle = status.kind === "accelerated" || (status.kind === "original" && now >= terms.vestingEnd);
  const claim = !settle && (status.kind === "original" || (status.kind === "pendingExit" && now >= status.snapshot)) && values.unpaid > 0n;
  return <article className="position">
    <div className="section-head"><div><strong><code>{short(datum.id)}</code></strong>{owns && <span className="badge green">Your position</span>}</div>
      <TxLink hash={position.utxo.input.txHash} /></div>
    <Metrics items={[
      ["Principal", ada(datum.principal)], ["Claimed", ada(datum.claimed)],
      ["Vested, unpaid", ada(values.unpaid)], ["Unvested principal", <span className="protected">{ada(values.unvested)}</span>],
      ["Locked principal", ada(values.locked)], ["Investor reserve", ada(datum.reserve)],
    ]} />
    {status.kind === "pendingExit" && <p className="muted">Frozen exit entitlement: <strong className="protected">{ada(values.unvested + datum.reserve)}</strong> to investor (unvested + reserve); <strong>{ada(values.unpaid)}</strong> to founder before min-ADA top-ups.</p>}
    {wallet && <div className="position-actions">
      {founder && claim && <ActionForm title="Founder claim" action="Review claim" prepare={(data) => prepare(positionAction(wallet, campaign, position, "claim", data))}>
        <Field name="claim" label="Claim amount (ADA)" inputMode="decimal" required
          help="A claim must leave some principal locked. Review uses the exact validity bound; a small payout may require a separate min-ADA top-up." />
      </ActionForm>}
      {owns && exit && <ActionForm title="Protected exit" action="Review exit" prepare={(data) => prepare(positionAction(wallet, campaign, position, "exit", data))} />}
      {settle && <ActionForm title="Terminal settlement" action="Review settlement" prepare={(data) => prepare(positionAction(wallet, campaign, position, "settle", data))}>
        <p className="muted">Release the remaining principal to the founder and return the reserve to the investor. Any funded wallet can pay the fee.</p>
      </ActionForm>}
    </div>}
  </article>;
}

function Governance({ campaign, now, wallet, prepare }: { campaign: Campaign; now: bigint; wallet: Wallet | null; prepare: Prepare }) {
  const { status, terms } = campaign.datum;
  const canApprove = status.kind === "original" && now >= terms.fundingClose && now < terms.vestingEnd;
  const voter = terms.voters.some((key) => wallet?.keys.has(key));
  const remaining = status.kind === "original" ? 0 : Math.max(0, Math.ceil(Number(status.deadline - now) / 1000));
  const countdown = `${Math.floor(remaining / 3600)}h ${Math.floor(remaining % 3600 / 60)}m ${remaining % 60}s`;
  return <section className="panel" id="governance">
    <p className="eyebrow">Fixed quorum · payment keys</p>
    <h2>Governance &amp; exit</h2>
    <Metrics items={[
      ["Original terms", `Linear vesting until ${date(terms.vestingEnd)}`],
      ["Acceleration terms", "Release remaining principal after investor exit window and activation"],
      ["Required signatures", `${terms.quorum} of ${terms.voters.length}`],
      ["Immutable exit window", `${terms.exitDuration / 1000n} seconds`],
    ]} />
    <details><summary>Eligible voter payment keys</summary>
      <ul>{terms.voters.map((key) => <li key={key}><code>{key}</code></li>)}</ul>
    </details>
    {status.kind === "original" ? <p className="muted">Approval is available after funding closes and before original maturity. It requires fixed payment-key signatures over one transaction.</p>
      : <div className="notice amber">
        <strong>{status.kind === "accelerated" ? "Acceleration activated" : remaining ? `Exit window remaining · ${countdown}` : "Exit window expired · activation available"}</strong>
        <p>Approved snapshot: {date(status.snapshot)}. Exit deadline: {date(status.deadline)}.</p>
        <p>The countdown is an estimate from the indexed Preprod tip and this device’s clock. The validator determines validity. After expiry, the position can no longer exit; after activation, remaining principal can be settled to the founder.</p>
      </div>}
    {wallet && canApprove && <div className="position-actions">
      <ActionForm title="Coordinate approval" action="Build approval for quorum" prepare={(data) => prepare(approve(wallet, campaign, data))}>
        <p>Coordinate with voters before building. A draft is valid for under two minutes. Share its unsigned CBOR; collect each witness against the exact same transaction.</p>
        <fieldset><legend>Select {terms.quorum.toString()} eligible signers</legend>
          {terms.voters.map((key) => <label className="check" key={key}>
            <input name="voter" type="checkbox" value={key} /><code>{key}</code>{wallet.keys.has(key) ? " (your wallet)" : ""}
          </label>)}
        </fieldset>
      </ActionForm>
      {voter && <ActionForm title="Sign a coordinator’s draft" action="Review imported approval"
        prepare={(data) => prepare(importApproval(wallet, campaign, data))}>
        <Field name="unsigned" label="Unsigned approval transaction CBOR" multiline required
          help="Paste the coordinator’s unsigned CBOR. Review it and return the wallet witness to the coordinator." />
      </ActionForm>}
    </div>}
    {wallet && status.kind === "pendingExit" && now >= status.deadline && <ActionForm title="Activation"
      action="Review activation" prepare={() => prepare(activate(wallet, campaign))}>
      <p>Anyone can pay for activation after the exit deadline. Activation does not pay the founder; settlement is separate.</p>
    </ActionForm>}
  </section>;
}

function CampaignDetail({ campaign, snapshot, now, wallet, prepare }: {
  campaign: Campaign; snapshot: Snapshot; now: bigint; wallet: Wallet | null; prepare: Prepare;
}) {
  const { datum, utxo } = campaign;
  const { terms, status } = datum;
  const positions = snapshot.positions.filter((position) => position.datum.campaignId === datum.id);
  const [history, setHistory] = useState<History>();
  const [historyIssue, setHistoryIssue] = useState("");
  const [mine, setMine] = useState(false);
  useEffect(() => {
    let active = true;
    setHistoryIssue("");
    campaignHistory(datum, snapshot.scripts.address).then((result) => {
      if (active) setHistory(result);
    }).catch((error) => { if (active) setHistoryIssue(message(error)); });
    return () => { active = false; };
  }, [datum, snapshot.scripts.address]);
  const principal = new Map(history?.principal);
  positions.forEach(({ datum }) => principal.set(datum.id, datum.principal));
  const values = positions.map(({ datum: position }) => entitlement(datum, position, now));
  const currentPositions = mine && wallet ? positions.filter(({ datum: position }) => wallet.keys.has(position.investor)) : positions;
  const funding = status.kind === "original" && now + 4_000n < terms.fundingClose;
  return <>
    <section className="panel">
      <div className="section-head"><div><p className="eyebrow">Campaign ledger</p><h2>Capital overview</h2></div>
        <span className={`badge ${status.kind === "pendingExit" ? "amber" : ""}`}>{stateName(campaign, now)}</span></div>
      <Metrics items={[
        ["Observed funding", ada(sum([...principal.values()]))], ["Locked principal", ada(sum(values.map((item) => item.locked)))],
        ["Vested, unpaid (open)", ada(sum(values.map((item) => item.unpaid)))], ["Claimed on open positions", ada(sum(positions.map(({ datum: p }) => p.claimed)))],
      ]} />
      <p className="muted">Indexer estimates from current authenticated positions and available recent history. Observed funding can omit older closed positions; it is not an on-chain cap. Reserves are separate.</p>
      <dl className="terms">
        <div><dt>Campaign identity</dt><dd><code>{datum.id}</code></dd></div>
        <div><dt>Founder payment key</dt><dd><code>{terms.founder}</code></dd></div>
        <div><dt>Founder payout address</dt><dd><code>{payout(terms.founder)}</code></dd></div>
        <div><dt>Funding closes</dt><dd>{date(terms.fundingClose)}</dd></div>
        <div><dt>Vesting starts</dt><dd>{date(terms.vestingStart)}</dd></div>
        <div><dt>Original maturity</dt><dd>{date(terms.vestingEnd)}</dd></div>
        <div><dt>Current config transaction</dt><dd><TxLink hash={utxo.input.txHash} /></dd></div>
      </dl>
    </section>
    <section className="panel" id="positions">
      <div className="section-head"><div><p className="eyebrow">Independent positions</p><h2>Positions &amp; claims</h2></div>
        {wallet && <label className="check"><input type="checkbox" checked={mine} onChange={(event) => setMine(event.target.checked)} /> Only my positions</label>}</div>
      {funding && wallet && <div className="inset">
        <ActionForm title="Fund a position" action="Review deposit" prepare={(data) => prepare(deposit(wallet, campaign, data))}>
          <Field name="principal" label="Principal (ADA)" inputMode="decimal" required />
          <Field name="reserve" label="Investor reserve (ADA)" inputMode="decimal" defaultValue="3" required
            help="Returned on exit or settlement. Keep additional test ADA for fees and separate ADA-only collateral for script transactions." />
        </ActionForm>
      </div>}
      {funding && !wallet && <p className="notice">Connect a Preprod wallet to fund a position before the funding deadline.</p>}
      {!funding && <p className="muted">This campaign is no longer accepting deposits within the current transaction window.</p>}
      {currentPositions.map((position) => <PositionCard key={position.datum.id} {...{ campaign, position, now, wallet, prepare }} />)}
      {!currentPositions.length && <p className="muted">No matching open positions are indexed.</p>}
    </section>
    <Governance {...{ campaign, now, wallet, prepare }} />
    <section className="panel">
      <p className="eyebrow">Indexer history</p><h2>Founder payouts</h2>
      <p className="muted">Protocol entitlement paid per observed transaction, excluding wallet change and min-ADA top-ups. History covers up to 30 recent transactions at the shared script address.</p>
      {historyIssue && <p className="error notice" role="status">{historyIssue}</p>}
      {!history && !historyIssue && <p>Reading indexed payout history…</p>}
      {history?.payouts.length ? <ul className="history" role="list">{history.payouts.map((item) =>
        <li key={item.hash}><div><strong>{item.kind}</strong><small>{date(item.time * 1000)}</small></div><strong>{ada(item.amount)}</strong><TxLink hash={item.hash} /></li>
      )}</ul> : history && <p>No founder payouts were found in this range.</p>}
    </section>
  </>;
}

function readTracking(): Tracking | null {
  try {
    const recent = JSON.parse(localStorage.getItem("unrug-preprod-transaction") ?? "null");
    return recent && hashPattern.test(recent.hash) && hashPattern.test(recent.campaignId) && Number.isSafeInteger(recent.until)
      && ["submitted", "pending", "confirmed", "failed"].includes(recent.status) ? recent : null;
  } catch { return null; }
}

function App() {
  const [page, setPage] = useState(getPage);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [load, setLoad] = useState({ busy: true, issue: "" });
  const [wallets, setWallets] = useState(() => BrowserWallet.getInstalledWallets());
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [walletStatus, setWalletStatus] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tracking, setTracking] = useState(readTracking);
  const [trackError, setTrackError] = useState("");
  const [, tick] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const operation = useRef(false);
  const refreshing = useRef(false);
  const checking = useRef(false);
  const pending = tracking?.status === "submitted" || tracking?.status === "pending";
  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setLoad({ busy: true, issue: "" });
    try {
      const latest = await discover();
      setSnapshot(latest);
      setLoad({ busy: false, issue: "" });
    } catch (error) { setLoad({ busy: false, issue: message(error) }); }
    finally { refreshing.current = false; }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    const onRoute = () => {
      if (getPage() === "content") return;
      setPage(getPage());
      requestAnimationFrame(() => heading.current?.focus());
    };
    const onFocus = () => setWallets(BrowserWallet.getInstalledWallets());
    window.addEventListener("hashchange", onRoute);
    window.addEventListener("focus", onFocus);
    window.addEventListener("load", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("hashchange", onRoute);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("load", onFocus);
    };
  }, [refresh]);
  useEffect(() => {
    try { if (tracking) localStorage.setItem("unrug-preprod-transaction", JSON.stringify(tracking)); } catch { /* Tracking is still available for this session. */ }
  }, [tracking]);
  const checkTransaction = useCallback(async (item: Tracking) => {
    if (checking.current) return;
    checking.current = true;
    const update = (status: Tracking["status"], note: string) =>
      setTracking((latest) => latest?.hash === item.hash && (latest.status === "submitted" || latest.status === "pending")
        ? { ...latest, status, note } : latest);
    try {
      const confirmed = await txConfirmation(item.hash);
      setTrackError("");
      if (confirmed?.block && confirmed.valid_contract === false) {
        update("failed", "Included with failed script validation; collateral may have been taken.");
        void refresh();
      } else if (confirmed?.block && confirmed.valid_contract === true) {
        update("confirmed", "Included in a Preprod block.");
        void refresh();
      } else if ((await tip()).slot > item.until + 20) {
        if (!item.note?.startsWith("Validity expired")) {
          update("pending", "Validity expired and inclusion has not been indexed. Verify the transaction on Cardanoscan before preparing a replacement.");
        }
      } else if (item.status === "submitted") {
        update("pending", item.note || "Waiting for Blockfrost to index inclusion.");
      }
    } catch (error) { setTrackError(message(error)); }
    finally { checking.current = false; }
  }, [refresh]);
  useEffect(() => {
    if (!pending || !tracking) return;
    const timer = window.setInterval(() => void checkTransaction(tracking), 8_000);
    return () => window.clearInterval(timer);
  }, [tracking, pending, checkTransaction]);

  async function selectWallet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("wallet") ?? "");
    const selected = wallets.find((entry) => entry.id === id);
    if (!selected || connecting) return;
    setConnecting(true);
    setWalletStatus("");
    try { setWallet(await connect(id, selected.name)); }
    catch (error) { setWallet(null); setWalletStatus(message(error)); }
    finally { setConnecting(false); }
  }

  async function prepare(task: Promise<Draft>) {
    if (operation.current) { void task.catch(() => undefined); throw new Error("Another review is being prepared."); }
    operation.current = true;
    try { setDraft(await task); } finally { operation.current = false; }
  }

  async function ensureFresh(tx: Draft["tx"]) {
    const block = await tip();
    if (tx.validity?.until === undefined || tx.validity.until <= chainTime(block)) {
      throw new Error("This transaction expired. Close the review, refresh and build a new transaction.");
    }
  }

  async function submit(draft: Draft) {
    if (pending) throw new Error("Resolve the currently tracked transaction before starting another submission.");
    const { tx, campaignId } = draft;
    if (!tx.signedTx || tx.validity?.invalidHereafter === undefined) throw new Error("The review is missing required signatures or a finite validity interval.");
    await ensureFresh(tx);
    const states = [draft.title !== "Create campaign" ? campaignId : undefined, draft.positionId]
      .filter((id): id is string => Boolean(id));
    const live = await Promise.all(states.map((id) => current(id)));
    if (!live.every((state) => [...tx.referenceInputs, ...tx.inputs].some((input) =>
      input.txHash === state.input.txHash && input.outputIndex === state.input.outputIndex))) {
      throw new Error("The campaign or position changed. Close the review, refresh and rebuild.");
    }
    const item: Tracking = { hash: tx.txHash, campaignId, until: tx.validity.invalidHereafter, status: "submitted" };
    try { await tx.submit(); }
    catch (error) {
      if ((error as { code?: unknown })?.code === "REJECTED") throw error;
      item.note = `Submission delivery could not be verified: ${message(error)}. Checking the transaction ID.`;
    }
    setTracking(item);
    setDraft(null);
    void checkTransaction(item);
  }
  const campaignId = page.startsWith("campaign/") ? page.slice(9).toLowerCase() : "";
  const campaign = snapshot?.campaigns.find(({ datum }) => datum.id === campaignId);
  const creating = page === "create";
  const title = creating ? "Create a campaign" : campaignId ? `Campaign ${hashPattern.test(campaignId) ? short(campaignId) : ""}` : "Campaigns";
  const now = BigInt(snapshot ? chainTime(snapshot.block) : 0);
  useEffect(() => { document.title = `${title} | Unrug`; }, [title]);
  return <>
    <a className="skip" href="#content" onClick={(event) => { event.preventDefault(); heading.current?.focus(); }}>Skip to content</a>
    <header className="topbar"><div className="shell header-content">
      <a className="brand" href="#"><span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>Unrug</a>
      <nav aria-label="Primary"><a href="#" aria-current={!creating && !campaignId ? "page" : undefined}>Campaigns</a>
        <a href="#create" aria-current={creating ? "page" : undefined}>Create campaign</a></nav>
      <span className="environment"><span aria-hidden="true" /> Preprod · Test ADA</span>
    </div></header>
    <main className="shell">
      <div className="page-head"><div>
        <p className="eyebrow">Cardano funding workspace</p>
        <h1 ref={heading} id="content" tabIndex={-1}>{title}</h1>
        <p className="tagline">{creating ? "Set the funding, vesting and investor exit terms before taking deposits."
          : campaignId ? "Review the on-chain terms, open positions and release conditions." : "Fund ideas, not blind promises."}</p>
      </div>
      <div className="wallet">
        {wallet ? <div className="wallet-connected"><div><strong>{wallet.name}</strong><small><code>{short(wallet.address)}</code></small></div>
          <button type="button" onClick={() => { setWallet(null); setWalletStatus(""); }}>Disconnect</button>
          <details><summary>Payment key for approvals</summary><code>{wallet.key}</code></details></div> :
          <form className="wallet-form" onSubmit={(event) => void selectWallet(event)}>
            {wallets.length ? <div className="actions">
              <label htmlFor="wallet">Wallet</label>
              <select id="wallet" name="wallet" required>{wallets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
              <button className="primary" disabled={connecting}>{connecting ? "Connecting…" : "Connect wallet"}</button>
            </div> : <><p>No CIP-30 browser wallet detected.</p><button type="button" onClick={() => setWallets(BrowserWallet.getInstalledWallets())}>Detect wallets</button></>}
          </form>}
        {walletStatus && <p className="error" role="status">{walletStatus}</p>}
      </div></div>
      <div className="chainbar"><div><strong>Preprod ledger</strong>
        <small>{snapshot ? `Indexed block ${snapshot.block.height.toLocaleString("en-US")} · ${date(snapshot.block.time * 1000)}` : "Blockfrost indexer"}</small></div>
        <button type="button" onClick={() => void refresh()} disabled={load.busy}>{load.busy ? "Refreshing…" : "Refresh chain data"}</button></div>
      {load.issue && <p className="notice error" role="status">{load.issue}{snapshot && " Showing previously indexed data."}</p>}
      {tracking && <section className="notice tx-status">
        <h2>Transaction status</h2>
        <p role="status"><strong>{tracking.status[0].toUpperCase() + tracking.status.slice(1)}</strong> · {tracking.note || "Provider accepted the submission."}</p>
        {trackError && <p className="error" role="status">{trackError}</p>}
        <div className="actions"><TxLink hash={tracking.hash} />
          {tracking.status === "confirmed" && <a href={campaignHref(tracking.campaignId)}>Open campaign</a>}
          {pending && <button onClick={() => void checkTransaction(tracking)}>Check confirmation</button>}
          {pending && tracking.note?.startsWith("Validity expired") && <button onClick={() => {
            setTracking(null);
            try { localStorage.removeItem("unrug-preprod-transaction"); } catch { /* Storage may be blocked. */ }
          }}>Clear expired tracking</button>}
        </div>
      </section>}
      <div className="stack">
        {creating ? <CreateCampaign key={wallet?.address ?? "none"} {...{ wallet, prepare }} />
          : campaign && snapshot ? <CampaignDetail key={campaignId} {...{ campaign, snapshot, now, wallet, prepare }} />
          : campaignId ? <section className="panel empty"><h2>Campaign not available</h2>
            <p>{hashPattern.test(campaignId) ? "Refresh if it was recently created or if the provider is unavailable." : "Campaign identities contain 64 hexadecimal characters."}</p><a href="#">Back to campaigns</a></section>
          : !snapshot && load.busy ? <section className="panel empty"><h2>Discovering campaigns</h2><p>Reading the Preprod indexer.</p></section>
          : <CampaignList {...{ snapshot, now }} />}
      </div>
    </main>
    <footer className="shell footer"><strong>Unrug</strong><span>Cardano Preprod · Test ADA only</span>
      {snapshot && <details><summary>Validator deployment identifiers</summary><div>Policy <code>{snapshot.scripts.policyId}</code></div>
        <div>Script address <code>{snapshot.scripts.address}</code></div></details>}
    </footer>
    {draft && <Review draft={draft} wallet={wallet} close={() => setDraft(null)} submit={submit}
      pendingHash={pending ? tracking.hash : undefined} sign={async (tx, active) => {
        await Promise.all([ensureFresh(tx), checkWallet(active)]);
        return active.api.signTx(tx.tx, true, false);
      }} />}
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
