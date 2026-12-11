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
  if (status.kind === "accelerated") return "Early release active";
  if (status.kind === "pendingExit") return now < status.deadline ? "Exit window open" : "Ready to activate";
  return now < terms.fundingClose ? "Funding open" : now >= terms.vestingEnd ? "Ready for final payout" : "Funding closed";
};

function CampaignList({ snapshot, now }: { snapshot: Snapshot | null; now: bigint }) {
  if (!snapshot) return <div className="panel empty"><h2>Campaigns unavailable</h2><p>Use Refresh chain data to try again.</p></div>;
  if (!snapshot.campaigns.length) return <div className="panel empty">
    <h2>No campaigns found</h2><p>Start a campaign to accept funding on the test network.</p>
    <a className="button primary" href="#create">Create a campaign</a>
  </div>;
  return <section className="panel directory">
    <div className="section-head"><h2>Browse campaigns</h2>
      <span className="count">{snapshot.campaigns.length} found</span></div>
    <ul role="list">
      {snapshot.campaigns.map((campaign) => {
        const { id, terms, status } = campaign.datum;
        const active = snapshot.positions.filter(({ datum }) => datum.campaignId === id);
        return <li key={campaign.datum.id}>
          <div><a href={campaignHref(id)}>Campaign {short(id)}</a>
            <small>{status.kind === "pendingExit" ? `Exit deadline: ${date(status.deadline)}` : `Funding ${now >= terms.fundingClose ? "closed" : "closes"}: ${date(terms.fundingClose)}`}</small></div>
          <div className="directory-amount"><strong>{ada(sum(active.map(({ datum }) => datum.principal - datum.claimed)))}</strong>
            <small>Funding still locked</small></div>
          <span className={`badge ${campaign.datum.status.kind === "pendingExit" ? "amber" : ""}`}>{stateName(campaign, now)}</span>
        </li>;
      })}
    </ul>
  </section>;
}

function localDateTime(timestamp: number) {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function CreateCampaign({ wallet, prepare }: { wallet: Wallet | null; prepare: (task: Promise<Draft>) => Promise<void> }) {
  const [fundingClose] = useState(() => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000);
  return <section className="panel form-panel">
    {!wallet && <p className="notice">Connect the founder’s testnet wallet to create a campaign.</p>}
    <h2>Campaign setup</h2>
    <ActionForm key={wallet?.address} title="Set the funding schedule" action="Review campaign" disabled={!wallet}
      prepare={(data) => prepare(create(wallet!, data))}>
      <p className="muted">Funds become available to the founder gradually between the first and final release dates. These terms are fixed once the campaign is created.</p>
      <fieldset className="schedule-fields"><legend>Schedule (your local time)</legend>
        <Field name="close" label="Funding closes" type="datetime-local" defaultValue={localDateTime(fundingClose)} required />
        <Field name="start" label="Release starts" type="datetime-local" defaultValue={localDateTime(fundingClose)} required />
        <Field name="end" label="Full release" type="datetime-local" defaultValue={localDateTime(fundingClose + 60 * 60_000)} required />
      </fieldset>
      <p className="muted">Defaults: your wallet receives payouts and approves early release, investors have 10 minutes to exit before early release can be activated, and 5 test ADA stays locked for campaign setup.</p>
      <details className="disclosure">
        <summary>Customize payouts, approvals and exit timing</summary>
        <Field name="founder" label="Founder’s payout address" defaultValue={wallet?.address} required
          help="Use an address controlled by the connected wallet." />
        <fieldset><legend>Early release approval</legend>
          <Field name="voters" label="Approver wallet addresses" defaultValue={wallet?.address} multiline required
            help="Enter up to 16 distinct testnet addresses or payment key hashes, separated by spaces, commas or line breaks." />
          <Field name="quorum" label="Approvals required" type="number" min={1} max={16} defaultValue="1" required />
          <Field name="duration" label="Investor exit window (seconds)" type="number" min={10} defaultValue="600" required />
        </fieldset>
        <Field name="config" label="Campaign setup amount (ADA)" defaultValue="5" inputMode="decimal" required
          help="This amount stays locked for the campaign and cannot be withdrawn through Unrug." />
      </details>
    </ActionForm>
  </section>;
}

type Prepare = (task: Promise<Draft>) => Promise<void>;

function PositionCard({ campaign, position, number, now, wallet, prepare }: {
  campaign: Campaign; position: Position; number: number; now: bigint; wallet: Wallet | null; prepare: Prepare;
}) {
  const { terms, status } = campaign.datum;
  const { datum } = position;
  const owns = Boolean(wallet?.keys.has(datum.investor));
  const founder = Boolean(wallet?.keys.has(terms.founder));
  const values = entitlement(campaign.datum, datum, now);
  const exit = status.kind === "pendingExit" && now >= status.snapshot && now + 4_000n < status.deadline;
  const settle = status.kind === "accelerated" || (status.kind === "original" && now >= terms.vestingEnd);
  const claim = !settle && (status.kind === "original" || (status.kind === "pendingExit" && now >= status.snapshot)) && values.unpaid > 0n;
  const hasAction = wallet && ((owns && exit) || (founder && claim) || settle);
  return <article className="position">
    <div className="section-head"><h3>Deposit {number}</h3>{owns && <span className="badge green">Your deposit</span>}</div>
    <Metrics items={[
      ["Deposited", ada(datum.principal)], ["Still locked", ada(values.locked)],
      ["Due to founder at this point", ada(values.unpaid)],
    ]} />
    {status.kind === "pendingExit" && now < status.deadline && <p className="notice amber">Exit by <strong>{date(status.deadline)}</strong>. The investor receives <strong>{ada(values.unvested + datum.reserve)}</strong>, including their reserve. The founder receives <strong>{ada(values.unpaid)}</strong> before any minimum-output adjustments.</p>}
    {hasAction && <div className="position-actions">
      {owns && exit && <ActionForm title="Get your funds back" action="Review exit" context={`deposit ${number}`} prepare={(data) => prepare(positionAction(wallet, campaign, position, "exit", data))} />}
      {founder && claim && <ActionForm title="Claim available funds" action="Review claim" context={`deposit ${number}`} secondary={owns && exit} prepare={(data) => prepare(positionAction(wallet, campaign, position, "claim", data))}>
        <Field name="claim" label="Claim amount (ADA)" inputMode="decimal" required
          help="A partial claim must leave some funding locked. Review shows the exact payout." />
      </ActionForm>}
      {settle && <ActionForm title="Release the final payout" action="Review final payout" context={`deposit ${number}`} prepare={(data) => prepare(positionAction(wallet, campaign, position, "settle", data))}>
        <p className="muted">Send the remaining funding to the founder and return the reserve to the investor. Any connected wallet can pay the fee.</p>
      </ActionForm>}
    </div>}
    <details className="disclosure"><summary>Deposit {number} details</summary>
      <dl className="terms">
        <div><dt>Already paid to founder</dt><dd>{ada(datum.claimed)}</dd></div>
        <div><dt>Funding not yet released</dt><dd>{ada(values.unvested)}</dd></div>
        <div><dt>Investor reserve</dt><dd>{ada(datum.reserve)}</dd></div>
        <div><dt>Deposit ID</dt><dd><code>{datum.id}</code></dd></div>
        <div><dt>Latest transaction</dt><dd><TxLink hash={position.utxo.input.txHash} /></dd></div>
      </dl>
    </details>
  </article>;
}

function Governance({ campaign, now, wallet, prepare }: { campaign: Campaign; now: bigint; wallet: Wallet | null; prepare: Prepare }) {
  const { status, terms } = campaign.datum;
  const canApprove = status.kind === "original" && now >= terms.fundingClose && now < terms.vestingEnd;
  const voter = terms.voters.some((key) => wallet?.keys.has(key));
  const activateEarly = status.kind === "pendingExit" && now >= status.deadline;
  const allRequired = terms.quorum === BigInt(terms.voters.length);
  const founder = Boolean(wallet?.keys.has(terms.founder));
  const approvalForm = wallet && canApprove && <ActionForm key={wallet.address} title="Start an early release approval" action="Review approval"
    prepare={(data) => prepare(approve(wallet, campaign, data))}>
    {!allRequired && terms.quorum === 1n && <label className="field">Choose one approver
      <select name="voter" defaultValue={terms.voters.find((key) => wallet.keys.has(key)) ?? ""} required>
        <option value="" disabled>Select an approver</option>
        {terms.voters.map((key, index) => <option key={key} value={key}>
          Approver {index + 1}{wallet.keys.has(key) ? " (your wallet)" : ""}
        </option>)}
      </select>
    </label>}
    {!allRequired && terms.quorum > 1n && <fieldset><legend>Choose {terms.quorum.toString()} approvers</legend>
      {terms.voters.map((key, index) => <label className="check" key={key}>
        <input name="voter" type="checkbox" value={key} />
        Approver {index + 1}{wallet.keys.has(key) ? " (your wallet)" : ""}
      </label>)}
    </fieldset>}
    {allRequired && terms.voters.map((key) => <input key={key} name="voter" type="hidden" value={key} />)}
    {(!allRequired || !voter || terms.quorum > 1n) && <p className="muted">Have your approvers ready. They’ll need to sign the same draft in under two minutes.</p>}
  </ActionForm>;
  return <section className={`panel${canApprove || activateEarly ? " next-action" : ""}`} id="governance">
    <h2>Early release</h2>
    {status.kind === "original" ? <p className="muted">{canApprove
      ? `Early release requires ${terms.quorum} of ${terms.voters.length} listed approvers. Approval starts an exit window so investors can withdraw funds that haven’t been released.`
      : now < terms.fundingClose ? "Early release can be approved after funding closes." : "The original release schedule has ended."}</p>
      : <p className={status.kind === "pendingExit" ? "notice amber" : "muted"}>
        {status.kind === "accelerated" ? "Early release is active. The final payout is available on each open deposit."
          : activateEarly ? "The investor exit window has ended. Activate early release to make final payouts available."
          : <>Investors can review an exit on their deposits before <strong>{date(status.deadline)}</strong>. After that, anyone can activate early release.</>}
      </p>}
    {!wallet && (canApprove || activateEarly) && <p className="muted">Connect a wallet to continue.</p>}
    {approvalForm && (founder
      ? <div className="action-box">{approvalForm}</div>
      : <details className="disclosure"><summary>Start an approval as coordinator</summary>{approvalForm}</details>)}
    {wallet && voter && canApprove && <details className="disclosure">
      <summary>Review an approval someone sent you</summary>
      <ActionForm title="Approve early release" action="Review shared approval"
        prepare={(data) => prepare(importApproval(wallet, campaign, data))}>
        <Field name="unsigned" label="Shared approval draft" multiline required
          help="Paste the draft from the coordinator. After reviewing and signing, send your signature back to them." />
      </ActionForm>
    </details>}
    {wallet && activateEarly && <ActionForm title="Activate early release"
      action="Review activation" prepare={() => prepare(activate(wallet, campaign))}>
      <p>Activating opens final payouts. It does not send funds to the founder.</p>
    </ActionForm>}
    <details className="disclosure"><summary>Approval rules and approver keys</summary>
      <p>{terms.quorum.toString()} of {terms.voters.length} approvals required. The exit window lasts {terms.exitDuration / 1000n} seconds.</p>
      {status.kind !== "original" && <p>Approval effective: {date(status.snapshot)}. Exit deadline: {date(status.deadline)}.</p>}
      <ol>{terms.voters.map((key) => <li key={key}><code>{key}</code>{wallet?.keys.has(key) && " (your wallet)"}</li>)}</ol>
    </details>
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
  const funding = status.kind === "original" && now + 4_000n < terms.fundingClose;
  const founder = wallet?.keys.has(terms.founder);
  const exitOpen = status.kind === "pendingExit" && now < status.deadline;
  const showEarlyReleaseFirst = status.kind === "pendingExit" ? !exitOpen
    : status.kind === "original" && now >= terms.fundingClose && now < terms.vestingEnd &&
      (founder || terms.voters.some((key) => wallet?.keys.has(key)));
  const visiblePositions = positions.map((position, index) => ({
    position, number: index + 1, owns: Boolean(wallet?.keys.has(position.datum.investor)),
  })).filter(({ owns }) => !mine || !wallet || owns).sort((a, b) => Number(b.owns) - Number(a.owns));
  const hasOwnDeposit = visiblePositions.some(({ owns }) => owns);
  const earlyRelease = <Governance key="early-release" {...{ campaign, now, wallet, prepare }} />;
  const deposits = <section className={`panel${exitOpen ? " next-action" : ""}`} id="positions" key="positions">
    <div className="section-head"><h2>Deposits</h2>
      {wallet && positions.length > 0 && <label className="check"><input type="checkbox" checked={mine} onChange={(event) => setMine(event.target.checked)} /> Only my deposits</label>}
    </div>
    {status.kind === "pendingExit" && exitOpen && <p className="notice amber">
      {!hasOwnDeposit ? "Connect the wallet you used to fund a deposit to review an exit."
        : now < status.snapshot ? "Your exit will be available once the approval takes effect."
        : now + 4_000n >= status.deadline ? "There is no longer enough time to prepare a new exit."
        : "Review your exit on one of your deposits below."} The exit deadline is <strong>{date(status.deadline)}</strong>.
    </p>}
    {visiblePositions.map(({ position, number }) => <PositionCard key={position.datum.id} {...{ campaign, position, number, now, wallet, prepare }} />)}
    {!visiblePositions.length && <p className="muted">{mine && wallet ? "This wallet has no open deposits in this campaign." : "No open deposits found."}</p>}
  </section>;
  return <>
    {funding && <section className="panel next-action">
      <h2>Fund this campaign</h2>
      <p>Funding closes <strong>{date(terms.fundingClose)}</strong>. The founder can claim funds gradually from {date(terms.vestingStart)} to {date(terms.vestingEnd)}.</p>
      {wallet ? <ActionForm title="Enter an amount" action="Review funding" prepare={(data) => prepare(deposit(wallet, campaign, data))}>
        <Field name="principal" label="Funding amount (ADA)" inputMode="decimal" required />
        <p className="muted">The default 3 ADA reserve is returned when you exit or the deposit is paid out. Fees are separate.</p>
        <details className="disclosure"><summary>Change the refundable reserve</summary>
          <Field name="reserve" label="Refundable reserve (ADA)" inputMode="decimal" defaultValue="3" required />
        </details>
      </ActionForm> : <p className="notice">Connect a testnet wallet to fund this campaign.</p>}
    </section>}
    {showEarlyReleaseFirst ? [earlyRelease, deposits] : [deposits, earlyRelease]}
    <section className="panel">
      <div className="section-head"><h2>Campaign overview</h2>
        <span className={`badge ${status.kind === "pendingExit" ? "amber" : ""}`}>{stateName(campaign, now)}</span></div>
      <Metrics items={[
        ["Funding recorded", ada(sum([...principal.values()]))], ["Funding still locked", ada(sum(values.map((item) => item.locked)))],
      ]} />
      <dl className="terms">
        <div><dt>Funding closes</dt><dd>{date(terms.fundingClose)}</dd></div>
        <div><dt>Release starts</dt><dd>{date(terms.vestingStart)}</dd></div>
        <div><dt>Originally scheduled full release</dt><dd>{date(terms.vestingEnd)}</dd></div>
      </dl>
      <details className="disclosure"><summary>Campaign and balance details</summary>
        <p className="muted">Funding recorded uses open deposits and recent history. It can miss older closed deposits and excludes reserves.</p>
        <dl className="terms">
          <div><dt>Due to founder on open deposits</dt><dd>{ada(sum(values.map((item) => item.unpaid)))}</dd></div>
          <div><dt>Claimed on open deposits</dt><dd>{ada(sum(positions.map(({ datum: p }) => p.claimed)))}</dd></div>
          <div><dt>Campaign ID</dt><dd><code>{datum.id}</code></dd></div>
          <div><dt>Founder payment key</dt><dd><code>{terms.founder}</code></dd></div>
          <div><dt>Founder payout address</dt><dd><code>{payout(terms.founder)}</code></dd></div>
          <div><dt>Latest campaign transaction</dt><dd><TxLink hash={utxo.input.txHash} /></dd></div>
        </dl>
      </details>
    </section>
    <section className="panel">
      <h2>Founder payouts</h2>
      <p className="muted">Recent amounts released to the founder. Wallet change and minimum-output adjustments are separate.</p>
      {historyIssue && <details className="disclosure"><summary>Payout history unavailable — error details</summary><p>{historyIssue}</p></details>}
      {!history && !historyIssue && <p>Loading payout history…</p>}
      {history?.payouts.length ? <ul className="history" role="list">{history.payouts.map((item) =>
        <li key={item.hash}><div><strong>{item.kind === "Vested claim" ? "Founder claim" : item.kind === "Settlement" ? "Final payout" : item.kind}</strong><small>{date(item.time * 1000)}</small></div><strong>{ada(item.amount)}</strong><TxLink hash={item.hash} label="View payout" /></li>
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

const walletPreferenceKey = "unrug-preprod-wallet";

function rememberWallet(id?: string) {
  try {
    if (id) localStorage.setItem(walletPreferenceKey, id);
    else localStorage.removeItem(walletPreferenceKey);
  } catch { /* The wallet can still be used for this session. */ }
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
  const attemptedReconnect = useRef(false);
  const connectWallet = useCallback(async (id: string, name: string) => {
    setConnecting(true);
    setWalletStatus("");
    try {
      setWallet(await connect(id, name));
      rememberWallet(id);
    } catch (error) {
      setWallet(null);
      setWalletStatus(message(error));
    } finally {
      setConnecting(false);
    }
  }, []);
  useEffect(() => {
    if (attemptedReconnect.current) return;
    let saved: string | null;
    try { saved = localStorage.getItem(walletPreferenceKey); }
    catch { return; }
    const installed = wallets.find((entry) => entry.id === saved);
    if (!installed) return;
    attemptedReconnect.current = true;
    void connectWallet(installed.id, installed.name);
  }, [wallets, connectWallet]);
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
    attemptedReconnect.current = true;
    await connectWallet(id, selected.name);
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
      const failure = error as { cause?: { info?: unknown; message?: unknown } };
      const walletDetail = failure?.cause?.info ?? failure?.cause?.message;
      const reason = typeof walletDetail === "string" && walletDetail.trim()
        ? walletDetail.slice(0, 500)
        : message(error);
      item.note = `Submission could not be verified: ${reason}. Checking this transaction ID before another attempt.`;
    }
    setTracking(item);
    setDraft(null);
    void checkTransaction(item);
  }
  const campaignId = page.startsWith("campaign/") ? page.slice(9).toLowerCase() : "";
  const campaign = snapshot?.campaigns.find(({ datum }) => datum.id === campaignId);
  const creating = page === "create";
  const title = creating ? "Create a campaign" : campaignId ? "Campaign overview" : "Campaigns";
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
        {wallet ? <div className="wallet-connected"><div><strong>{wallet.name} connected</strong></div>
          <button type="button" onClick={() => { rememberWallet(); setWallet(null); setWalletStatus(""); }}>Disconnect</button>
          <details><summary>Wallet details</summary><code>{wallet.address}</code><p>Approval key: <code>{wallet.key}</code></p></details></div> :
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
