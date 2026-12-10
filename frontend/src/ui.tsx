import { useEffect, useId, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import type { BuiltTx } from "@meshsdk/core";
import type { Draft } from "./actions";
import { ada, date, explorer, message, payout, protocolDatum, short, type Wallet } from "./chain";

export function TxLink({ hash }: { hash: string }) {
  return <a href={explorer(hash)} target="_blank" rel="noreferrer" aria-label={`View transaction ${hash} on Cardanoscan (new tab)`}>{short(hash)} ↗</a>;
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
    onInvalid: (event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>) => sync(event.currentTarget, true),
  };
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    {help && <small id={`${id}-help`}>{help}</small>}
    {multiline ? <textarea rows={3} {...common} /> : <input {...props} {...common} />}
    {error && <small className="error" id={`${id}-error`}>{error}</small>}
  </div>;
}

export function ActionForm({ title, action, prepare, children, disabled }: {
  title: string; action: string; prepare: (data: FormData) => Promise<void>; children?: ReactNode; disabled?: boolean;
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
    <button className="primary" disabled={busy || disabled}>{busy ? "Preparing review…" : action}</button>
  </form>;
}

export function Metrics({ items }: { items: [string, ReactNode][] }) {
  return <dl className="metrics">{items.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Value({ value }: { value: BuiltTx["outputs"][number]["value"] }) {
  return <>{Object.entries(value).map(([unit, quantity]) =>
    <div key={unit}>{unit === "lovelace" ? ada(quantity) : <>{quantity.toString()} × <code>{unit}</code></>}</div>)}</>;
}

function Outputs({ title, outputs }: { title: string; outputs: BuiltTx["outputs"] }) {
  if (!outputs.length) return null;
  return <details open={title === "Outputs"}>
    <summary>{title} ({outputs.length})</summary>
    <ol>{outputs.map((output) => <li key={`${output.txHash}#${output.outputIndex}`}>
      <strong>{output.label ?? (output.change ? "Wallet change" : "Output")} #{output.outputIndex}</strong>
      <code className="block">{output.address}</code><Value value={output.value} />
    </li>)}</ol>
  </details>;
}

function Copyable({ label, content }: { label: string; content: string }) {
  const id = useId();
  const [status, setStatus] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(content); setStatus("Copied."); }
    catch { setStatus("Select and copy the text manually."); }
  }
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    <textarea id={id} readOnly rows={3} value={content} />
    <button type="button" onClick={() => void copy()}>Copy {label.toLowerCase()}</button>
    <small className="empty-status" role="status">{status}</small>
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
    if (!/^(?:[a-f0-9]{2}){1,16384}$/i.test(data)) throw new Error("Enter a hex-encoded CIP-30 witness set.");
    return tx.addWitnesses(data);
  }
  const missing = tx.missing;
  const campaign = tx.outputs.map(protocolDatum).find((datum) => datum?.kind === "campaign");
  return <dialog ref={modal} aria-labelledby={`${id}-title`} onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <div className="dialog-head">
      <div><p className="eyebrow">Transaction review · Preprod</p><h2 id={`${id}-title`}>{draft.title}</h2></div>
      <button type="button" disabled={Boolean(busy)} onClick={close}>Close review</button>
    </div>
    <p className="muted">Confirm exact inputs, outputs and fees before authorizing this transaction with your wallet.</p>
    <Metrics items={[
      ["Network fee", ada(tx.fee)], ["Collateral at risk if validation fails", tx.collateral ? ada(tx.collateral.total) : "None"],
      ["Valid from", tx.validity?.from !== undefined ? date(tx.validity.from) : "Unbounded"],
      ["Valid until (exclusive)", tx.validity?.until !== undefined ? date(tx.validity.until) : "Unbounded"],
    ]} />
    {campaign && <details open>
      <summary>Campaign terms in output</summary>
      <dl className="terms">
        <div><dt>Founder payout</dt><dd><code>{payout(campaign.terms.founder)}</code></dd></div>
        <div><dt>Funding closes</dt><dd>{date(campaign.terms.fundingClose)}</dd></div>
        <div><dt>Vesting starts</dt><dd>{date(campaign.terms.vestingStart)}</dd></div>
        <div><dt>Vesting ends</dt><dd>{date(campaign.terms.vestingEnd)}</dd></div>
        <div><dt>Quorum</dt><dd>{campaign.terms.quorum.toString()} of {campaign.terms.voters.length}</dd></div>
        <div><dt>Exit duration</dt><dd>{(campaign.terms.exitDuration / 1000n).toString()} seconds</dd></div>
        {campaign.status.kind !== "original" && <>
          <div><dt>Snapshot</dt><dd>{date(campaign.status.snapshot)}</dd></div>
          <div><dt>Exit deadline</dt><dd>{date(campaign.status.deadline)}</dd></div>
        </>}
      </dl>
      <ul>{campaign.terms.voters.map((voter) => <li key={voter}><code>{voter}</code></li>)}</ul>
    </details>}
    <p>Transaction ID <code className="block">{tx.txHash}</code></p>
    {Object.entries({ "Spent inputs": tx.inputs, "Reference inputs": tx.referenceInputs, "Collateral inputs": tx.collateral?.inputs ?? [] })
      .filter(([, inputs]) => inputs.length > 0).map(([title, inputs]) => <details key={title}>
        <summary>{title} ({inputs.length})</summary>
        <ol>{inputs.map((input) => <li key={`${input.txHash}#${input.outputIndex}`}>
          <code>{input.txHash}#{input.outputIndex}</code><code className="block">{input.address}</code><Value value={input.value} />
        </li>)}</ol>
      </details>)}
    <Outputs title="Outputs" outputs={tx.outputs} />
    {tx.collateral?.return && <Outputs title="Collateral return if validation fails" outputs={[tx.collateral.return]} />}
    {approval === "coordinate" && <>
      <p>Send this unsigned CBOR to the selected voters. They must review the same campaign and return their wallet witness before this transaction expires.</p>
      <Copyable label="Unsigned transaction" content={tx.tx} />
      <div className="field"><label htmlFor={`${id}-import`}>Returned witness CBOR</label>
        <textarea id={`${id}-import`} value={imported} onChange={(event) => setImported(event.target.value)} rows={2} />
        <button type="button" disabled={Boolean(busy)} onClick={() => void run("Verifying witness…", async () => {
          const count = tx.missing.length;
          await addWitness(imported.trim());
          if (tx.missing.length === count) throw new Error("This witness provided no new required signatures.");
          setImported("");
          setInfo("Witness verified for this transaction.");
        })}>Verify and add witness</button>
      </div>
    </>}
    {approval && <details open>
      <summary>{missing.length} of {tx.signers.keyHashes.length} required keys still unsigned</summary>
      <ul>{tx.signers.keys.map(({ keyHash, roles }) => <li key={keyHash}>
        <code>{keyHash}</code> · {roles.join(", ")} · {missing.some((key) => key.keyHash === keyHash) ? "Missing" : "Verified"}
      </li>)}</ul>
    </details>}
    {witness && <Copyable label="Verified wallet witness" content={witness} />}
    <p role="status" className={error ? "error notice" : "empty-status"}>{error || info || busy}</p>
    {pendingHash && approval !== "witness" && <p className="muted">Check the pending transaction before submitting another one.</p>}
    <div className="actions">
      <button type="button" className="primary" disabled={Boolean(busy) || !wallet || !missing.length || Boolean(witness)}
        onClick={() => wallet && void run("Waiting for wallet signature…", async () => {
          const count = tx.missing.length;
          const signed = await sign(tx, wallet);
          if (!signed) throw new Error("The wallet did not return a witness.");
          await addWitness(signed);
          if (tx.missing.length === count) throw new Error("This wallet did not sign a missing required key.");
          if (approval === "witness") setWitness(signed);
          setInfo("Wallet witness verified.");
        })}>{approval === "witness" ? "Sign voter witness" : "Sign with wallet"}</button>
      {approval !== "witness" && <button type="button" className="primary" disabled={Boolean(busy) || Boolean(missing.length) || Boolean(pendingHash)}
        onClick={() => void run("Submitting signed transaction…", async () => submit(draft))}>Submit to Preprod</button>}
    </div>
  </dialog>;
}
