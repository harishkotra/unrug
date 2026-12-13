import { useEffect, useId, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import type { BuiltTx } from "@meshsdk/core";
import type { Draft } from "./actions";
import { ada, date, explorer, message, payout, protocolDatum, short, type Wallet } from "./chain";

export function TxLink({ hash, label = short(hash) }: { hash: string; label?: string }) {
  return <a href={explorer(hash)} target="_blank" rel="noreferrer" aria-label={`${label} — transaction ${short(hash)} on Cardanoscan (new tab)`}>{label} <span aria-hidden="true">↗</span></a>;
}

export function Field({ label, help, multiline, ...props }: InputHTMLAttributes<HTMLInputElement> & {
  label: string; help?: string; multiline?: boolean;
}) {
  const id = useId();
  const [error, setError] = useState("");
  const sync = (control: HTMLInputElement | HTMLTextAreaElement, force = false) =>
    setError(force || control.matches(":user-invalid") ? control.validationMessage : "");
  const common = {
    id, name: props.name, required: props.required, defaultValue: props.defaultValue as string | undefined,
    autoComplete: "off", autoCapitalize: "none", spellCheck: false,
    "aria-invalid": Boolean(error), "aria-describedby": [help && `${id}-help`, error && `${id}-error`].filter(Boolean).join(" ") || undefined,
    onBlur: (event: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => sync(event.currentTarget),
    onInput: (event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>) => sync(event.currentTarget),
    onInvalid: (event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const disclosure = event.currentTarget.closest("details");
      if (disclosure) disclosure.open = true;
      sync(event.currentTarget, true);
    },
  };
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    {help && <small id={`${id}-help`}>{help}</small>}
    {multiline ? <textarea rows={3} {...common} /> : <input {...props} {...common} />}
    {error && <small className="error" id={`${id}-error`}>{error}</small>}
  </div>;
}

export function ActionForm({ title, action, prepare, children, disabled, secondary, context }: {
  title: string; action: string; prepare: (data: FormData) => Promise<void>; children?: ReactNode;
  disabled?: boolean; secondary?: boolean; context?: string;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorRef = useRef<HTMLParagraphElement>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const data = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try { await prepare(data); } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  return <form aria-labelledby={id} onSubmit={submit} method="post">
    <h3 id={id}>{title}</h3>
    {children}
    <p className={error ? "error notice" : "empty-status"} tabIndex={-1} ref={errorRef} role="status">{error}</p>
    <button type="submit" className={secondary ? undefined : "primary"} disabled={busy || disabled}
      aria-label={!busy && context ? `${action} for ${context}` : undefined}>{busy ? "Preparing review…" : action}</button>
  </form>;
}

export function Metrics({ items }: { items: [string, ReactNode][] }) {
  return <dl className="metrics">{items.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Value({ value }: { value: Readonly<Record<string, bigint>> }) {
  return <>{Object.entries(value).map(([unit, quantity]) =>
    <div key={unit}>{unit === "lovelace" ? ada(quantity) : <>{quantity.toString()} × <code>{unit}</code></>}</div>)}</>;
}

function Outputs({ title, outputs }: { title: string; outputs: BuiltTx["outputs"] }) {
  if (!outputs.length) return null;
  return <section className="review-outputs">
    <h3>{title}</h3>
    <ol role="list">{outputs.map((output) => <li key={`${output.txHash}#${output.outputIndex}`}>
      <strong>{output.change ? "Wallet change" : output.label === "campaign" ? "Campaign setup"
        : output.label === "position" ? "Locked deposit" : `Destination ${output.outputIndex + 1}`}</strong>
      {output.value.lovelace !== undefined && <div>{ada(output.value.lovelace)}</div>}
      <details><summary>Recipient address</summary><code>{output.address}</code></details>
      {Object.keys(output.value).some((unit) => unit !== "lovelace") && <details>
        <summary>Other assets</summary>
        <Value value={Object.fromEntries(Object.entries(output.value).filter(([unit]) => unit !== "lovelace"))} />
      </details>}
    </li>)}</ol>
  </section>;
}

function Copyable({ label, content }: { label: string; content: string }) {
  const id = useId();
  const [status, setStatus] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(content); setStatus("Copied."); }
    catch { setStatus("Select and copy the text manually."); }
  }
  return <div className="copyable">
    <button type="button" onClick={() => void copy()}>Copy {label.toLowerCase()}</button>
    <small className="empty-status" role="status">{status}</small>
    <details><summary>Show {label.toLowerCase()}</summary>
      <div className="field"><label htmlFor={id}>{label}</label><textarea id={id} readOnly rows={3} value={content} /></div>
    </details>
  </div>;
}

export function Review({ draft, wallet, close, sign, submit, pendingHash }: {
  draft: Draft; wallet: Wallet | null; close: () => void;
  sign: (tx: BuiltTx, wallet: Wallet) => Promise<string>;
  submit: (draft: Draft) => Promise<void>; pendingHash?: string;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const { tx, approval } = draft;
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [witness, setWitness] = useState("");
  const [imported, setImported] = useState("");
  const id = useId();
  useEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  async function run(label: string, task: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setError("");
    setInfo("");
    try { await task(); } catch (failure) { setError(message(failure)); }
    finally { setBusy(""); }
  }
  function addWitness(data: string) {
    if (!/^(?:[a-f0-9]{2}){1,16384}$/i.test(data)) throw new Error("Paste the signature the approver copied from their review.");
    return tx.addWitnesses(data);
  }
  const missing = tx.missing;
  const campaign = tx.outputs.map(protocolDatum).find((datum) => datum?.kind === "campaign");
  const title = ({
    "Fund position": "Fund campaign", "Claim vested principal": "Claim available funds",
    "Exit position": "Exit deposit", "Settle position": "Release final payout",
    "Activate acceleration": "Activate early release", "Coordinate acceleration approval": "Start early release approval",
    "Review voter approval": "Approve early release",
  } as Record<string, string>)[draft.title] ?? draft.title;
  const needsSharedSignatures = tx.signers.keys.some(({ keyHash }) => !wallet?.keys.has(keyHash));
  const canSignAndSubmit = approval !== "witness" && !needsSharedSignatures;
  return <dialog ref={modal} aria-labelledby={`${id}-title`} onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <div className="dialog-head">
      <div><p className="eyebrow">Review · Test network</p><h2 id={`${id}-title`}>{title}</h2></div>
      <button type="button" autoFocus disabled={Boolean(busy)} onClick={close}>Close review</button>
    </div>
    <p><strong>{draft.summary}</strong></p>
    <p className="muted">{approval === "witness"
      ? "Check what you’re approving. Your signature goes back to the coordinator; this screen won’t submit anything."
      : canSignAndSubmit
        ? "Check the amounts, recipients and fee. If you approve in your wallet, Unrug will submit this transaction to Preprod."
        : "Check the amounts, recipients and fee. Submit after all required signatures are collected."}</p>
    <Metrics items={[
      ["Network fee", ada(tx.fee)], ["Collateral at risk if validation fails", tx.collateral ? ada(tx.collateral.total) : "None"],
      ["Review expires", tx.validity?.until !== undefined ? date(tx.validity.until) : "No expiry"],
    ]} />
    {campaign && <section>
      <h3>Campaign terms</h3>
      <dl className="terms">
        <div><dt>Funding closes</dt><dd>{date(campaign.terms.fundingClose)}</dd></div>
        <div><dt>Release starts</dt><dd>{date(campaign.terms.vestingStart)}</dd></div>
        <div><dt>Originally scheduled full release</dt><dd>{date(campaign.terms.vestingEnd)}</dd></div>
        <div><dt>Approvals required</dt><dd>{campaign.terms.quorum.toString()} of {campaign.terms.voters.length}</dd></div>
        <div><dt>Exit window</dt><dd>{(campaign.terms.exitDuration / 1000n).toString()} seconds</dd></div>
        {campaign.status.kind !== "original" && <>
          <div><dt>Approval effective</dt><dd>{date(campaign.status.snapshot)}</dd></div>
          <div><dt>Exit deadline</dt><dd>{date(campaign.status.deadline)}</dd></div>
        </>}
      </dl>
    </section>}
    <Outputs title="Where funds go" outputs={tx.outputs} />
    {approval === "coordinate" && <details className="disclosure" open={needsSharedSignatures}>
      <summary>Share this draft and collect signatures</summary>
      <p>Send this draft to the selected approvers. They can review and sign it from the campaign page. Add their signatures before the draft expires.</p>
      <Copyable label="Approval draft" content={tx.tx} />
      <div className="field"><label htmlFor={`${id}-import`}>Signature from an approver</label>
        <textarea id={`${id}-import`} value={imported} onChange={(event) => setImported(event.target.value)} rows={2} />
        <button type="button" disabled={Boolean(busy) || !imported.trim()} onClick={() => void run("Checking signature…", async () => {
          const count = tx.missing.length;
          await addWitness(imported.trim());
          if (tx.missing.length === count) throw new Error("This did not add any new required signatures.");
          setImported("");
          setInfo("Signature added.");
        })}>Add signature</button>
      </div>
    </details>}
    <details className="disclosure">
      <summary>Technical transaction details</summary>
      <p>Transaction ID <code className="block">{tx.txHash}</code></p>
      <p>Valid from: {tx.validity?.from !== undefined ? date(tx.validity.from) : "Unbounded"}</p>
      {campaign && <>
        <p>Founder payout address <code className="block">{payout(campaign.terms.founder)}</code></p>
        <p>Approver keys</p>
        <ol>{campaign.terms.voters.map((voter) => <li key={voter}><code>{voter}</code></li>)}</ol>
      </>}
      {approval && <ul>{tx.signers.keys.map(({ keyHash, roles }) => <li key={keyHash}>
        <code>{keyHash}</code> · {roles.join(", ")} · {missing.some((key) => key.keyHash === keyHash) ? "Missing" : "Verified"}
      </li>)}</ul>}
      {Object.entries({ "Spent inputs": tx.inputs, "Reference inputs": tx.referenceInputs, "Collateral inputs": tx.collateral?.inputs ?? [] })
        .filter(([, inputs]) => inputs.length > 0).map(([title, inputs]) => <details key={title}>
          <summary>{title} ({inputs.length})</summary>
          <ol>{inputs.map((input) => <li key={`${input.txHash}#${input.outputIndex}`}>
            <code>{input.txHash}#{input.outputIndex}</code><code className="block">{input.address}</code><Value value={input.value} />
          </li>)}</ol>
        </details>)}
      {tx.collateral?.return && <Outputs title="Collateral returned if validation fails" outputs={[tx.collateral.return]} />}
    </details>
    {approval === "coordinate" && <p>{missing.length ? `${missing.length} of ${tx.signers.keyHashes.length} required signatures still needed.` : "All required signatures are ready."}</p>}
    {witness && <Copyable label="Signature for the coordinator" content={witness} />}
    <p role="status" className={error ? "error notice" : "empty-status"}>{error || info || busy}</p>
    {pendingHash && approval !== "witness" && <p className="muted">Check the pending transaction before submitting another one.</p>}
    <div className="actions">
      {missing.length > 0 && <button type="button" className="primary"
        disabled={Boolean(busy) || !wallet || Boolean(witness) || (canSignAndSubmit && Boolean(pendingHash))}
        onClick={() => wallet && void run("Waiting for wallet signature…", async () => {
          const count = tx.missing.length;
          const signed = await sign(tx, wallet);
          if (!signed) throw new Error("The wallet did not return a witness.");
          await addWitness(signed);
          if (tx.missing.length === count) throw new Error("This wallet did not sign a missing required key.");
           if (approval === "witness") setWitness(signed);
           setInfo(approval === "witness" ? "Signature ready to copy." : "Wallet signature added.");
           if (canSignAndSubmit && tx.missing.length === 0) await submit(draft);
        })}>{approval === "witness" ? "Sign approval with wallet" : canSignAndSubmit ? "Sign and submit to Preprod" : "Sign with wallet"}</button>}
      {approval !== "witness" && !missing.length && <button type="button" className="primary" disabled={Boolean(busy) || Boolean(pendingHash)}
        onClick={() => void run("Submitting signed transaction…", async () => submit(draft))}>Submit transaction</button>}
    </div>
  </dialog>;
}
