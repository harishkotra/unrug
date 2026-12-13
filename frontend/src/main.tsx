import { useCallback, useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { BrowserWallet } from "@meshsdk/core";
import {
  ada, campaignHistory, chainTime, checkWallet, connect, current, date, discover, entitlement,
  hashPattern, message, payout, tip, txConfirmation, type Campaign, type Position, type Wallet,
} from "./chain";
import { activate, approve, create, deposit, importApproval, positionAction, type Draft } from "./actions";
import { ActionForm, Field, Metrics, Review, TxLink } from "./ui";
import "./style.css";
import "./wallet.css";

type Snapshot = Awaited<ReturnType<typeof discover>>;
type History = Awaited<ReturnType<typeof campaignHistory>>;
type Tracking = { hash: string; campaignId: string; until: number; status: "submitted" | "pending" | "confirmed" | "failed"; note?: string };

const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
const campaignHref = (id: string) => `#campaign/${id}`;
const getPage = () => location.hash.slice(1);
function focusSection(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: "start" });
}

const stateName = (campaign: Campaign, now: bigint) => {
  const { terms, status } = campaign.datum;
  if (status.kind === "accelerated" || (status.kind === "original" && now >= terms.vestingEnd)) return "Final payouts available";
  if (status.kind === "pendingExit") {
    if (now < status.snapshot) return "Early release approved";
    return now < status.deadline ? "Exit window open" : "Exit window ended";
  }
  if (now < terms.fundingClose) return "Accepting funding";
  return now < terms.vestingStart ? "Waiting for release to start" : "Funds releasing gradually";
};

function Welcome({ heading }: { heading: Ref<HTMLHeadingElement> }) {
  return <section className="welcome" aria-labelledby="content">
    <div className="welcome-copy">
      <p className="eyebrow">Fundraising on Cardano</p>
      <h1 ref={heading} id="content" tabIndex={-1}>Back projects with a clear payout schedule.</h1>
      <p>See when a founder can claim your funding and what happens if the campaign decides to release funds early.</p>
      <div className="welcome-actions">
        <a className="button primary" href="#browse" onClick={(event) => {
          event.preventDefault();
          focusSection("browse");
        }}>Browse campaigns</a>
        <a className="button" href="#create">Start a campaign</a>
      </div>
      <small>Browse without a wallet. Funding uses test ADA.</small>
    </div>
    <div className="welcome-flow">
      <h2>How Unrug works</h2>
      <ol role="list">
        <li><div><strong>Back a campaign</strong><p>Deposit test ADA by the funding deadline.</p></div></li>
        <li><div><strong>The founder claims funds over time</strong><p>The schedule sets how much the founder can claim and when.</p></div></li>
        <li><div><strong>If early release is approved, you can exit</strong><p>When the exit window opens, the founder’s share stops growing. During the window, backers can take back the rest of their deposit.</p></div></li>
      </ol>
    </div>
  </section>;
}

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
      {snapshot.campaigns.map((campaign, index) => {
        const { id, terms, status } = campaign.datum;
        const active = snapshot.positions.filter(({ datum }) => datum.campaignId === id);
        return <li key={campaign.datum.id}>
          <div><a href={campaignHref(id)}>Campaign {index + 1}</a>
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

function CreateCampaign({ wallet, prepare, onConnect }: {
  wallet: Wallet | null; prepare: Prepare; onConnect: () => void;
}) {
  const [fundingClose] = useState(() => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000);
  const [settings, setSettings] = useState(() => ({
    close: localDateTime(fundingClose),
    start: localDateTime(fundingClose),
    end: localDateTime(fundingClose + 60 * 60_000),
    quorum: "1",
    duration: "600",
    config: "5",
  }));
  const [close, start, end] = [settings.close, settings.start, settings.end].map((value) => Date.parse(value));
  const complete = [close, start, end].every(Number.isFinite);
  const ordered = close <= start && start < end;
  const previewDate = (time: number) => Number.isFinite(time)
    ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Choose a date";
  return <section className="panel form-panel" aria-labelledby="setup">
    <h2 id="setup">Campaign setup</h2>
    {!wallet && <div className="notice actions">
      <p>Try out a schedule below. Connect the founder’s wallet when you’re ready to create the campaign.</p>
      <button type="button" onClick={onConnect}>Connect wallet</button>
    </div>}
    <div className="creation-layout" onInput={(event) => {
      const control = event.target;
      if (control instanceof HTMLInputElement && Object.hasOwn(settings, control.name)) {
        const { name, value } = control;
        setSettings((current) => ({ ...current, [name]: value }));
      }
    }}>
    <ActionForm title="Set the funding schedule" action="Review campaign" disabled={!wallet || !complete || !ordered}
      prepare={(data) => prepare(create(wallet!, data))}>
      <p className="muted">Backers can deposit until funding closes. The founder can claim a growing share between the two release dates.</p>
      <fieldset className="schedule-fields"><legend>Schedule (your local time)</legend>
        <Field name="close" label="Funding closes" type="datetime-local" defaultValue={settings.close} required />
        <Field name="start" label="Release starts" type="datetime-local" defaultValue={settings.start} required />
        <Field name="end" label="Full amount available" type="datetime-local" defaultValue={settings.end} required />
      </fieldset>
      {complete && !ordered && <p className="error" role="status">Release must start at or after funding closes. The full release date must be later than the start date.</p>}
      <details className="disclosure" key={wallet?.address}>
        <summary>Advanced settings: payouts, approvals and setup amount</summary>
        <Field name="founder" label="Founder’s payout address" defaultValue={wallet?.address} required
          help="Use an address controlled by the connected wallet." />
        <fieldset><legend>Early release approval</legend>
          <Field name="voters" label="Approver wallet addresses" defaultValue={wallet?.address} multiline required
            help="Enter up to 16 different testnet wallet addresses, separated by spaces, commas or line breaks. Approval keys also work." />
          <Field name="quorum" label="Approvals required" type="number" min={1} max={16} defaultValue={settings.quorum} required />
          <Field name="duration" label="Backer exit window (seconds)" type="number" min={10} defaultValue={settings.duration} required />
        </fieldset>
        <Field name="config" label="Campaign setup amount (ADA)" defaultValue={settings.config} inputMode="decimal" required
          help="This amount stays locked for the campaign and cannot be withdrawn through Unrug." />
      </details>
    </ActionForm>
    <section className="creation-preview" aria-labelledby="preview">
      <h3 id="preview">Campaign preview</h3>
      <dl>
        <div><dt>Last chance to back</dt><dd>{previewDate(close)}</dd></div>
        <div><dt>Founder claims start</dt><dd>{previewDate(start)}</dd></div>
        <div><dt>Full amount available</dt><dd>{previewDate(end)}</dd></div>
      </dl>
      <p>By default, the founder’s wallet receives payouts and approves early release.</p>
      <p>If early release is approved, backers have {settings.duration === "600" ? "10 minutes" : settings.duration ? `${settings.duration} seconds` : "the chosen time"} to exit once the window opens. Approvals needed: {settings.quorum || "—"}.</p>
      <p>Setup amount locked: {settings.config ? `${settings.config} test ADA` : "—"}. Campaign terms are fixed after creation.</p>
    </section>
    </div>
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
    {owns && status.kind === "pendingExit" && now < status.deadline && <p className="notice amber">Exit by <strong>{date(status.deadline)}</strong>. You get back <strong>{ada(values.unvested + datum.reserve)}</strong>, including your refundable reserve. The founder receives <strong>{ada(values.unpaid)}</strong>. Your review shows the exact amounts and fees.</p>}
    {hasAction && <div className="position-actions">
      {owns && exit && <ActionForm title="Get your funds back" action="Review exit" context={`deposit ${number}`} prepare={(data) => prepare(positionAction(wallet, campaign, position, "exit", data))} />}
      {founder && claim && <ActionForm title="Claim available funds" action="Review claim" context={`deposit ${number}`} secondary={owns && exit} prepare={(data) => prepare(positionAction(wallet, campaign, position, "claim", data))}>
        <Field name="claim" label="Claim amount (ADA)" inputMode="decimal" required
          help="A partial claim must leave some funding locked. Review shows the exact payout." />
      </ActionForm>}
      {settle && <ActionForm title="Release the final payout" action="Review final payout" context={`deposit ${number}`} prepare={(data) => prepare(positionAction(wallet, campaign, position, "settle", data))}>
        <p className="muted">Send the remaining funding to the founder and return the refundable reserve to the backer. Any connected wallet can pay the fee.</p>
      </ActionForm>}
    </div>}
    <details className="disclosure"><summary>Deposit {number} details</summary>
      <dl className="terms">
        <div><dt>Already paid to founder</dt><dd>{ada(datum.claimed)}</dd></div>
        <div><dt>Funding not yet released</dt><dd>{ada(values.unvested)}</dd></div>
        <div><dt>Refundable reserve</dt><dd>{ada(datum.reserve)}</dd></div>
        <div><dt>Deposit ID</dt><dd><code>{datum.id}</code></dd></div>
        <div><dt>Latest transaction</dt><dd><TxLink hash={position.utxo.input.txHash} label="View on Cardanoscan" /></dd></div>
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
  return <section className="panel" id="governance" tabIndex={-1} aria-labelledby="early-release-title">
    <h2 id="early-release-title">Early release</h2>
    {status.kind === "original" ? <p className="muted">{canApprove
      ? `Early release requires ${terms.quorum} of ${terms.voters.length} listed approvers. The exit window lets backers take back the share the founder isn’t yet entitled to.`
      : now < terms.fundingClose ? "Early release can be approved after funding closes." : "The original release schedule has ended."}</p>
      : <p className={status.kind === "pendingExit" ? "notice amber" : "muted"}>
        {status.kind === "accelerated" ? "Early release is active. The final payout is available on each open deposit."
           : activateEarly ? "The backer exit window has ended. Enable final payouts to make the remaining funds available."
           : <>Backers can review an exit on their deposits before <strong>{date(status.deadline)}</strong>. After that, anyone can enable final payouts.</>}
      </p>}
    {!wallet && (canApprove || activateEarly) && <p className="muted">Connect a wallet to continue.</p>}
    {approvalForm && (founder
      ? <div className="action-box">{approvalForm}</div>
      : <details className="disclosure"><summary>Organize an early release approval</summary>{approvalForm}</details>)}
    {wallet && voter && canApprove && <details className="disclosure">
      <summary>Review an approval someone sent you</summary>
      <ActionForm title="Approve early release" action="Review shared approval"
        prepare={(data) => prepare(importApproval(wallet, campaign, data))}>
        <Field name="unsigned" label="Shared approval draft" multiline required
          help="Paste the draft from the coordinator. After reviewing and signing, send your signature back to them." />
      </ActionForm>
    </details>}
    {wallet && activateEarly && <ActionForm title="Enable final payouts"
      action="Review enabling payouts" prepare={() => prepare(activate(wallet, campaign))}>
      <p>This makes final payouts available. Funds are sent only when someone releases a deposit’s final payout.</p>
    </ActionForm>}
    <details className="disclosure"><summary>Approval rules and technical details</summary>
      <p>{terms.quorum.toString()} of {terms.voters.length} approvals required. The exit window lasts {terms.exitDuration / 1000n} seconds.</p>
      {status.kind !== "original" && <p>Approval effective: {date(status.snapshot)}. Exit deadline: {date(status.deadline)}.</p>}
      <ol>{terms.voters.map((key) => <li key={key}><code>{key}</code>{wallet?.keys.has(key) && " (your wallet)"}</li>)}</ol>
    </details>
  </section>;
}

function CampaignDetail({ campaign, snapshot, now, wallet, prepare, heading, onConnect }: {
  campaign: Campaign; snapshot: Snapshot; now: bigint; wallet: Wallet | null; prepare: Prepare;
  heading: Ref<HTMLHeadingElement>; onConnect: () => void;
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
  const founder = Boolean(wallet?.keys.has(terms.founder));
  const approver = terms.voters.some((key) => wallet?.keys.has(key));
  const backer = positions.some(({ datum: position }) => wallet?.keys.has(position.investor));
  const exitOpen = status.kind === "pendingExit" && now < status.deadline;
  const finalPayout = status.kind === "accelerated" || (status.kind === "original" && now >= terms.vestingEnd);
  const currentStep = finalPayout || (status.kind === "pendingExit" && !exitOpen) ? "Settle"
    : status.kind === "pendingExit" && now >= status.snapshot ? "Exit"
    : now >= terms.fundingClose ? "Approve" : "Fund";
  const claimable = founder && values.some(({ unpaid }) => unpaid > 0n)
    && (status.kind === "original" || (status.kind === "pendingExit" && now >= status.snapshot));
  const roles = [founder && "Founder", backer && "Backer with open deposits", approver && "Approver"].filter(Boolean);
  let next: { description: string; label?: string; target?: string };
  if (finalPayout) {
    next = positions.length
      ? { description: "The remaining funding can go to the founder and the refundable reserves can go back to backers.", label: "Go to final payouts", target: "positions" }
      : { description: "There are no open deposits left to pay out.", label: "See payout history", target: "payouts" };
  } else if (status.kind === "pendingExit") {
    if (!exitOpen) {
      next = { description: "The exit window has ended. Anyone can enable final payouts.", label: "Go to early release", target: "governance" };
    } else if (now < status.snapshot) {
      next = { description: `The window opens ${date(status.snapshot)} and closes ${date(status.deadline)}.` };
    } else if (now + 4_000n >= status.deadline) {
      next = { description: "The window is closing. There isn’t enough time to prepare a new exit." };
    } else if (backer) {
      next = { description: `You can take back the share the founder isn’t yet entitled to until ${date(status.deadline)}.`, label: "Go to your deposits", target: "positions" };
    } else if (claimable) {
      next = { description: "You can claim the amount available to you when the exit window opened.", label: "Go to founder claims", target: "positions" };
    } else {
      next = { description: `Backers can exit until ${date(status.deadline)}. Connect with the wallet used to make a deposit to exit.` };
    }
  } else if (funding) {
    next = { description: `Backers can deposit test ADA until ${date(terms.fundingClose)}.`, label: "Go to funding", target: "fund-campaign" };
  } else if (now < terms.fundingClose) {
    next = { description: "Funding is about to close. There isn’t enough time to prepare a new deposit." };
  } else if (claimable) {
    next = { description: "Some funding is available to claim now. Choose a deposit to review your claim.", label: "Go to founder claims", target: "positions" };
  } else if (founder || approver) {
    next = { description: "You can review the approval process if the campaign needs to release funds early.", label: "Go to early release", target: "governance" };
  } else {
    next = { description: now < terms.vestingStart
      ? `The founder can begin claiming funds on ${date(terms.vestingStart)}.`
      : `The founder can claim a growing share until the full amount is available on ${date(terms.vestingEnd)}.`, label: "See release schedule", target: "campaign-terms" };
  }
  const connectForAction = !wallet && (next.target === "fund-campaign" || next.target === "governance" || next.target === "positions");
  const switchForExit = !backer && !claimable && status.kind === "pendingExit" && now >= status.snapshot && now + 4_000n < status.deadline;
  const target = next.target;
  const visiblePositions = positions.map((position, index) => ({
    position, number: index + 1, owns: Boolean(wallet?.keys.has(position.datum.investor)),
  })).filter(({ owns }) => !mine || !wallet || owns).sort((a, b) => Number(b.owns) - Number(a.owns));
  const hasOwnDeposit = visiblePositions.some(({ owns }) => owns);
  const earlyRelease = <Governance key="early-release" {...{ campaign, now, wallet, prepare }} />;
  const deposits = <section className="panel" id="positions" key="positions" tabIndex={-1} aria-labelledby="positions-title">
    <div className="section-head"><h2 id="positions-title">Deposits</h2>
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
    <section className="panel campaign-hero" aria-labelledby="content">
      <div className="campaign-hero-copy">
        <a className="back-link" href="#">‹ All campaigns</a>
        <h1 ref={heading} id="content" tabIndex={-1}>Campaign overview</h1>
        <div className="campaign-badges">
          <span className={`badge ${status.kind === "pendingExit" ? "amber" : "green"}`}>{stateName(campaign, now)}</span>
          <span className="badge">{wallet ? roles.join(" · ") || "Visitor" : "Browsing without a wallet"}</span>
        </div>
        <Metrics items={[
          ["Recorded funding", ada(sum([...principal.values()]))], ["Funding still locked", ada(sum(values.map((item) => item.locked)))],
        ]} />
      </div>
      <div className="campaign-next">
        <h2>What’s next</h2>
        <p>{next.description}</p>
        {connectForAction || switchForExit ? <button className="primary" type="button" onClick={onConnect}>{wallet ? "Manage wallet" : "Connect wallet"}</button>
          : target && <button className="primary" type="button" onClick={() => {
            if (target === "positions") setMine(backer && exitOpen);
            focusSection(target);
          }}>{next.label}</button>}
      </div>
      <div className="campaign-progress">
        <h2 id="progress-title">Campaign progress</h2>
        <ol role="list" aria-labelledby="progress-title">
          {["Fund", "Approve", "Exit", "Settle"].map((step) => <li key={step} aria-current={step === currentStep ? "step" : undefined}>
            {step}{step === currentStep && <small>Current step</small>}
          </li>)}
        </ol>
        <p>Approval and exit apply only if the campaign takes the early release path. Settling sends the final payout.</p>
      </div>
    </section>
    {funding && <section className="panel" id="fund-campaign" tabIndex={-1} aria-labelledby="fund-title">
      <h2 id="fund-title">Back this campaign</h2>
      <p>Funding closes <strong>{date(terms.fundingClose)}</strong>. The founder can claim funds gradually from {date(terms.vestingStart)} to {date(terms.vestingEnd)}.</p>
      {wallet ? <ActionForm title="Enter an amount" action="Review funding" prepare={(data) => prepare(deposit(wallet, campaign, data))}>
        <Field name="principal" label="Funding amount (ADA)" inputMode="decimal" required />
        <p className="muted">The default 3 ADA reserve is returned when you exit or the deposit is paid out. Fees are separate.</p>
        <details className="disclosure"><summary>Change the refundable reserve</summary>
          <Field name="reserve" label="Refundable reserve (ADA)" inputMode="decimal" defaultValue="3" required />
        </details>
      </ActionForm> : <p className="notice">Connect a testnet wallet to fund this campaign.</p>}
    </section>}
    {next.target === "governance" ? [earlyRelease, deposits] : [deposits, earlyRelease]}
    <section className="panel" id="campaign-terms" tabIndex={-1} aria-labelledby="terms-title">
      <h2 id="terms-title">Release schedule</h2>
      <dl className="terms">
        <div><dt>Funding closes</dt><dd>{date(terms.fundingClose)}</dd></div>
        <div><dt>Release starts</dt><dd>{date(terms.vestingStart)}</dd></div>
        <div><dt>Originally scheduled full release</dt><dd>{date(terms.vestingEnd)}</dd></div>
      </dl>
      <details className="disclosure"><summary>Balance and technical details</summary>
        <p className="muted">Funding recorded uses open deposits and recent history. It can miss older closed deposits and excludes reserves.</p>
        <dl className="terms">
          <div><dt>Due to founder on open deposits</dt><dd>{ada(sum(values.map((item) => item.unpaid)))}</dd></div>
          <div><dt>Claimed on open deposits</dt><dd>{ada(sum(positions.map(({ datum: p }) => p.claimed)))}</dd></div>
          <div><dt>Campaign ID</dt><dd><code>{datum.id}</code></dd></div>
          <div><dt>Founder payment key</dt><dd><code>{terms.founder}</code></dd></div>
          <div><dt>Founder payout address</dt><dd><code>{payout(terms.founder)}</code></dd></div>
          <div><dt>Latest campaign transaction</dt><dd><TxLink hash={utxo.input.txHash} label="View on Cardanoscan" /></dd></div>
        </dl>
      </details>
    </section>
    <section className="panel" id="payouts" tabIndex={-1} aria-labelledby="payouts-title">
      <h2 id="payouts-title">Founder payouts</h2>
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
  const [walletOpen, setWalletOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const walletTrigger = useRef<HTMLButtonElement>(null);
  const walletPopup = useRef<HTMLDivElement>(null);
  const nativePopover = "popover" in HTMLElement.prototype;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tracking, setTracking] = useState(readTracking);
  const [trackError, setTrackError] = useState("");
  const [, tick] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const operation = useRef(false);
  const refreshing = useRef(false);
  const checking = useRef(false);
  const attemptedReconnect = useRef(false);
  const closeWalletPopup = useCallback(() => {
    walletPopup.current?.hidePopover?.();
    setWalletOpen(false);
    walletTrigger.current?.focus();
  }, []);
  const positionWalletPopup = useCallback(() => {
    const trigger = walletTrigger.current;
    const popup = walletPopup.current;
    if (!trigger || !popup) return;
    const bounds = trigger.getBoundingClientRect();
    popup.style.setProperty("--wallet-top", `${Math.max(0, bounds.bottom)}px`);
    popup.style.setProperty("--wallet-right", `${document.documentElement.clientWidth - bounds.right}px`);
  }, []);
  function openWallet() {
    const trigger = walletTrigger.current;
    trigger?.focus();
    if (!walletOpen) trigger?.click();
  }
  useEffect(() => {
    if (!walletOpen) return;
    positionWalletPopup();
    window.addEventListener("resize", positionWalletPopup);
    window.addEventListener("scroll", positionWalletPopup, { passive: true });
    return () => {
      window.removeEventListener("resize", positionWalletPopup);
      window.removeEventListener("scroll", positionWalletPopup);
    };
  }, [walletOpen, positionWalletPopup]);
  useEffect(() => {
    if (nativePopover || !walletOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (walletPopup.current?.contains(target) || walletTrigger.current?.contains(target))) return;
      setWalletOpen(false);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeWalletPopup();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [nativePopover, walletOpen, closeWalletPopup]);
  const connectWallet = useCallback(async (id: string, name: string) => {
    setConnecting(true);
    setWalletStatus("");
    try {
      setWallet(await connect(id, name));
      rememberWallet(id);
      return true;
    } catch (error) {
      setWallet(null);
      setWalletStatus(message(error));
      return false;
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
    if (await connectWallet(id, selected.name)) {
      const popup = walletPopup.current;
      if (nativePopover ? popup?.matches(":popover-open") : popup && !popup.hidden) closeWalletPopup();
    }
  }

  async function copyWalletDetail(value: string, label: string) {
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus(`${label} copied.`);
    } catch {
      setCopyStatus(`Couldn’t copy automatically. Select and copy the ${label.toLowerCase()} above.`);
    }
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
      <div className="header-account">
        <span className="environment"><span aria-hidden="true" /> Preprod · Test ADA</span>
        <button type="button" className="wallet-trigger" ref={walletTrigger}
          aria-controls="wallet-popup" aria-expanded={walletOpen}
          popoverTarget={nativePopover ? "wallet-popup" : undefined}
          onClick={() => {
            positionWalletPopup();
            setCopyStatus("");
            if (!nativePopover) setWalletOpen(!walletOpen);
          }}>
          {wallet && <span className="wallet-connected-dot" aria-hidden="true" />}
          <span>{wallet?.name ?? (connecting ? "Connecting…" : walletStatus ? "Retry wallet" : "Connect wallet")}</span>
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        <div id="wallet-popup" className="wallet-popup" ref={walletPopup} popover={nativePopover ? "auto" : undefined}
          hidden={!nativePopover && !walletOpen}
          onToggle={nativePopover ? (event) => setWalletOpen(event.newState === "open") : undefined}>
          {wallet ? <>
            <p className="wallet-popup-title">{wallet.name} connected</p>
            <p className="wallet-network">Cardano Preprod · Test ADA</p>
            <dl className="wallet-details">
              <div><dt>Wallet address</dt><dd><code>{wallet.address}</code></dd></div>
            </dl>
            <div className="wallet-detail-actions">
              <button type="button" onClick={() => void copyWalletDetail(wallet.address, "Address")}>Copy address</button>
            </div>
            <details className="disclosure"><summary>Approval key</summary>
              <code className="block">{wallet.key}</code>
              <button type="button" onClick={() => void copyWalletDetail(wallet.key, "Approval key")}>Copy approval key</button>
            </details>
            <p className="wallet-feedback" role="status">{copyStatus}</p>
            <button type="button" className="wallet-disconnect" onClick={() => {
              closeWalletPopup();
              rememberWallet();
              setWallet(null);
              setWalletStatus("");
            }}>Disconnect</button>
          </> : <>
            <p className="wallet-popup-title">Connect wallet</p>
            <p className="wallet-network">Cardano Preprod · Test ADA</p>
            <form className="wallet-picker" onSubmit={(event) => void selectWallet(event)}>
              {wallets.length ? <>
                <label htmlFor="wallet">Browser wallet</label>
                <select id="wallet" name="wallet" required disabled={connecting}>{wallets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
                <button className="primary" disabled={connecting}>{connecting ? "Connecting…" : "Connect wallet"}</button>
              </> : <><p>No compatible Cardano browser wallet found.</p><button type="button" onClick={() => setWallets(BrowserWallet.getInstalledWallets())}>Check again</button></>}
            </form>
            <p className="wallet-feedback error" role="status">{walletStatus}</p>
          </>}
        </div>
      </div>
    </div></header>
    <main className="shell">
      {(creating || (campaignId && !campaign)) && <div className="page-head"><div>
        <a className="back-link" href="#">‹ All campaigns</a>
        <h1 ref={heading} id="content" tabIndex={-1}>{title}</h1>
        {creating && <p className="tagline">Choose when backers can deposit and when the founder can claim the funds.</p>}
      </div></div>}
      {!creating && !campaignId && <Welcome heading={heading} />}
      {load.issue && <p className="notice error" role="status">{load.issue}{snapshot && " Showing previously indexed data."}</p>}
      {tracking && <section className="notice tx-status">
        <h2>Transaction status</h2>
        <p role="status"><strong>{tracking.status[0].toUpperCase() + tracking.status.slice(1)}</strong> · {tracking.note || "Provider accepted the submission."}</p>
        {trackError && <p className="error" role="status">{trackError}</p>}
        <div className="actions"><TxLink hash={tracking.hash} label="View on Cardanoscan" />
          {tracking.status === "confirmed" && <a href={campaignHref(tracking.campaignId)}>Open campaign</a>}
          {pending && <button onClick={() => void checkTransaction(tracking)}>Check confirmation</button>}
          {pending && tracking.note?.startsWith("Validity expired") && <button onClick={() => {
            setTracking(null);
            try { localStorage.removeItem("unrug-preprod-transaction"); } catch { /* Storage may be blocked. */ }
          }}>Clear expired tracking</button>}
        </div>
      </section>}
      <div className="stack" id="browse" tabIndex={-1}>
        {creating ? <CreateCampaign {...{ wallet, prepare }} onConnect={openWallet} />
          : campaign && snapshot ? <CampaignDetail key={campaignId} {...{ campaign, snapshot, now, wallet, prepare, heading }}
              onConnect={openWallet} />
          : campaignId ? <section className="panel empty"><h2>Campaign not available</h2>
            <p>{hashPattern.test(campaignId) ? "If the campaign was recently created, refresh to check for it again." : "This campaign link isn’t valid."}</p><a href="#">Back to campaigns</a></section>
          : !snapshot && load.busy ? <section className="panel empty"><h2>Loading campaigns</h2><p>Checking the test network for campaigns.</p></section>
          : <CampaignList {...{ snapshot, now }} />}
      </div>
      <div className="chainbar"><div><strong>Campaign data</strong>
        <small>{snapshot ? `Last indexed block · ${date(snapshot.block.time * 1000)}` : "Waiting for the Preprod provider"}</small></div>
        <button type="button" onClick={() => void refresh()} disabled={load.busy}>{load.busy ? "Refreshing…" : "Refresh chain data"}</button></div>
    </main>
    <footer className="shell footer"><strong>Unrug</strong><span>Cardano Preprod · Test ADA only</span>
      <span>Built by <a href="https://harishkotra.me">Harish Kotra</a> · <a href="https://dailybuild.xyz">Check out my other builds</a></span>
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
