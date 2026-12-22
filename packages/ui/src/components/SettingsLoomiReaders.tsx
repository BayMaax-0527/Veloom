import type { I18nKey } from "@veloom/shared/I18n.js";
import { useState } from "react";
import type { CoreOptions, ReadingEngine, SourceOption } from "../../../shared/src/LoomCoreTypes.js";
import { useT } from "../app/UseLocale.js";
import { autoChatCovered, busyOnly, included, isMail, selectReader } from "./CoreSettingsScope.js";
import { canConfigureLoomi, LoomiUnavailable, type LoomiSettings } from "./SettingsLoomiControls.js";

type TranslateFn = (key: I18nKey, params?: Record<string, string | number>) => string;

function readerLabel(source: SourceOption, options: CoreOptions, t: TranslateFn) {
  if (isMail(source)) {
    const mailbox = options.mail.find((mail) => mail.id === source.selectionId);
    return [
      mailbox?.name,
      mailbox?.email || source.account || source.label,
      source.category === "mail" ? t("sc.readers.inbox") : t("sc.readers.sent"),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (source.tool) return [source.label, source.account, source.tool].filter(Boolean).join(" · ");
  if (source.category === "capture")
    return source.domain === "work" ? t("sc.readers.workCapture") : t("sc.readers.personalCapture");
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
  const { t } = useT();
  const index = current
    ? choices.findIndex((c) => c.provider === current.provider && c.model === current.model)
    : -1;
  const value = !current ? "" : index < 0 ? "retained" : String(index);
  return (
    <select
      aria-label={t("sc.readers.pickerAria", { label })}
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
      <option value="">{t("sc.readers.followScreening")}</option>
      {current && index < 0 && (
        <option value="retained" disabled>
          {t("sc.readers.unlistedModel", { provider: current.provider, model: current.model })}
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
  const { t } = useT();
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
      label: engine.label + " · " + (model === "default" ? t("sc.readers.defaultModel") : model),
    }))
  );
  const disabled = !canConfigureLoomi(loomi);
  const change = async (source: string, choice?: Choice) => {
    if (disabled) return;
    const model = choice && { provider: choice.provider, model: choice.model };
    if (await loomi.save(selectReader(form, source, model))) setSelected("");
  };
  const hint = !options.enabled
    ? t("sc.readers.hintEnable")
    : options.scopeIssue
      ? t("sc.readers.hintScopeIssue")
      : !sources.length
        ? t("sc.readers.hintAuthorize")
        : !choices.length
          ? t("sc.readers.hintAddProvider")
          : t("sc.readers.hintReady");
  return (
    <>
      <div className="vl-settings-row">
        <div>
          <div className="vl-setting-label">{t("sc.readers.title")}</div>
          <p>{hint}</p>
          {options.enabled &&
            options.automationReview &&
            !options.unavailable &&
            sources.some((s) => !s.paused) && (
              <p role="status" className="vl-loomi-warning">
                {t("sc.readers.modelChangedWarn")}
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
              aria-label={t("sc.readers.addSourceAria")}
              disabled={disabled || !choices.length}
              value={pending?.source ?? ""}
              onChange={(e) => setSelected(e.target.value)}
            >
              <option value="">{t("sc.readers.selectSource")}</option>
              {available.map((s) => (
                <option key={s.source} value={s.source}>
                  {readerLabel(s, options, t)}
                </option>
              ))}
            </select>
            {pending && (
              <ReaderPicker
                source={pending}
                choices={choices}
                change={change}
                label={readerLabel(pending, options, t)}
                disabled={disabled}
              />
            )}
          </div>
        )}
      </div>
      {assigned.map((s) => {
        const label = readerLabel(s, options, t);
        const reader = readers.get(s.source)!;
        return (
          <div key={s.source} className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{label}</div>
              {(s.paused || reader.thoughtLevel) && (
                <p>
                  {[
                    s.paused && t("sc.common.paused"),
                    reader.thoughtLevel && t("sc.readers.thoughtLevel", { level: reader.thoughtLevel }),
                  ]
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
