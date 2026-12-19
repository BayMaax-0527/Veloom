import { useState } from "react";
import type { CoreOptions, ReadingEngine, SourceOption } from "../../../shared/src/LoomCoreTypes.js";
import { autoChatCovered, busyOnly, included, isMail, selectReader } from "./CoreSettingsScope.js";
import { canConfigureLoomi, LoomiUnavailable, type LoomiSettings } from "./SettingsLoomiControls.js";

function readerLabel(source: SourceOption, options: CoreOptions) {
  if (isMail(source)) {
    const mailbox = options.mail.find((mail) => mail.id === source.selectionId);
    return [
      mailbox?.name,
      mailbox?.email || source.account || source.label,
      source.category === "mail" ? "收件箱" : "已发送",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (source.tool) return [source.label, source.account, source.tool].filter(Boolean).join(" · ");
  if (source.category === "capture") return source.domain === "work" ? "工作速记" : "个人速记";
  const repeated = options.sources?.some((s) => s.source !== source.source && s.label === source.label);
  return repeated
    ? [source.label, source.selectionId?.slice(-6) || source.source.slice(-6)].join(" · ")
    : source.label;
}

type Choice = Pick<ReadingEngine, "model" | "provider"> & { label: string };

function ReaderPicker({
  source,
  current,
  choices,
  disabled,
  change,
  label,
}: {
  source: SourceOption;
  current?: ReadingEngine;
  choices: Choice[];
  disabled: boolean;
  change: (source: string, choice?: Choice) => Promise<void>;
  label: string;
}) {
  const index = current
    ? choices.findIndex((c) => c.provider === current.provider && c.model === current.model)
    : -1;
  const value = !current ? "" : index < 0 ? "retained" : String(index);
  return (
    <select
      aria-label={label + "的初筛模型"}
      className="vl-settings-select"
      value={value}
      title={choices[index]?.label || (current && current.provider + " · " + current.model)}
      disabled={disabled}
      onChange={(e) => {
        const id = e.target.value;
        if (id === "") void change(source.source);
        else if (choices[Number(id)]) void change(source.source, choices[Number(id)]);
      }}
    >
      <option value="">跟随初筛模型</option>
      {current && index < 0 && (
        <option value="retained" disabled>
          {current.provider} · {current.model}（未在列表中）
        </option>
      )}
      {choices.map((choice, i) => (
        <option key={JSON.stringify([choice.provider, choice.model])} value={i}>
          {choice.label}
        </option>
      ))}
    </select>
  );
}

export function SettingsLoomiReaders({ loomi }: { loomi?: LoomiSettings }) {
  const [selected, setSelected] = useState("");
  const options = loomi?.options;
  if (!options || !loomi) return <LoomiUnavailable loomi={loomi} />;
  const form = options.selection;
  const readers = new Map(form.readers?.map((reader) => [reader.source, reader]));
  const sources = (options.sources ?? []).filter(
    (s) => (included(form, s) || autoChatCovered(form, options, s)) && !s.localOnly && !busyOnly(form, s)
  );
  const available = sources.filter((s) => !readers.has(s.source));
  const assigned = sources.filter((s) => readers.has(s.source));
  const pending = available.find((s) => s.source === selected);
  const choices = (options.engines ?? []).flatMap((engine) =>
    [...new Set(engine.models)].map((model) => ({
      provider: engine.id,
      model,
      label: engine.label + " · " + (model === "default" ? "默认模型" : model),
    }))
  );
  const disabled = !canConfigureLoomi(loomi);
  const change = async (source: string, choice?: Choice) => {
    if (disabled) return;
    const model = choice && { provider: choice.provider, model: choice.model };
    if (await loomi.save(selectReader(form, source, model))) setSelected("");
  };
  const hint = !options.enabled
    ? "请先在「视野」启用 Loomi。"
    : options.scopeIssue
      ? "部分来源不可用，请先在「视野」核对。"
      : !sources.length
        ? "在「视野」授权来源后，可为其单独指定初筛模型。"
        : !choices.length
          ? "请先接入可用的模型服务。"
          : "该来源的原文会交给指定模型，其他来源沿用上方设置。";
  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">按来源指定初筛模型</div>
          <p>{hint}</p>
          {options.enabled &&
            options.automationReview &&
            !options.unavailable &&
            sources.some((s) => !s.paused) && (
              <p role="status" className="vl-loomi-warning">
                模型已变化，请在 Loomi 的「视野」核对后恢复自动整理。
              </p>
            )}
          {options.enabled && options.unavailable && (
            <p className="vl-loomi-warning" role="status">
              {options.unavailable}
            </p>
          )}
        </div>
        {available.length > 0 && (
          <div className="vl-loomi-route-controls">
            <select
              className="vl-settings-select"
              aria-label="新增单独配置的来源"
              disabled={disabled || !choices.length}
              value={pending?.source ?? ""}
              onChange={(e) => setSelected(e.target.value)}
            >
              <option value="">选择来源…</option>
              {available.map((s) => (
                <option key={s.source} value={s.source}>
                  {readerLabel(s, options)}
                </option>
              ))}
            </select>
            {pending && (
              <ReaderPicker
                source={pending}
                choices={choices}
                change={change}
                label={readerLabel(pending, options)}
                disabled={disabled}
              />
            )}
          </div>
        )}
      </div>
      {assigned.map((s) => {
        const label = readerLabel(s, options);
        const reader = readers.get(s.source)!;
        return (
          <div key={s.source} className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{label}</div>
              {(s.paused || reader.thoughtLevel) && (
                <p>
                  {[s.paused && "已暂停", reader.thoughtLevel && "思考强度 " + reader.thoughtLevel]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              {s.unavailable && (
                <p className="vl-loomi-warning" role="status">
                  {s.unavailable}
                </p>
              )}
            </div>
            <ReaderPicker
              source={s}
              current={reader}
              choices={choices}
              change={change}
              label={label}
              disabled={disabled}
            />
          </div>
        );
      })}
    </>
  );
}
