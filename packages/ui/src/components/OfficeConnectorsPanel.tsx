import { useCallback, useEffect, useState } from "react";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes";
import { getVeloomClient } from "../services/VeloomClient.js";
import { CalendarConnectorSettings } from "./CalendarConnectorSettings.js";
import { MailConnectorSettings, mailAccountStatus } from "./MailConnectorSettings.js";

export { mailAccountStatus };

export interface OfficeConnectorsPanelProps {
  mode?: "all" | "mail" | "calendar";
  embedded?: boolean;
  onChanged?: () => void;
}

export function OfficeConnectorsPanel({
  mode = "all",
  embedded = false,
  onChanged,
}: OfficeConnectorsPanelProps) {
  const [mailAccounts, setMailAccounts] = useState<MailAccountConfig[]>([]);
  const [calendarFeeds, setCalendarFeeds] = useState<CalendarFeedConfig[]>([]);

  const reload = useCallback(async () => {
    try {
      const client = getVeloomClient();
      const [mails, cals] = await Promise.all([
        client.extensions.listMailAccounts(),
        client.extensions.listCalendarFeeds(),
      ]);
      setMailAccounts(mails);
      setCalendarFeeds(cals);
    } catch {
      // ignore initial load error in static SSR / minimal test harnesses
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const showMail = mode === "all" || mode === "mail";
  const showCal = mode === "all" || mode === "calendar";
  const cardClass = embedded ? "vl-connector-embedded" : "lv2-card";

  return (
    <>
      {showMail && (
        <MailConnectorSettings
          mailAccounts={mailAccounts}
          cardClass={cardClass}
          onReload={reload}
          onChanged={onChanged}
        />
      )}
      {showCal && (
        <CalendarConnectorSettings
          calendarFeeds={calendarFeeds}
          cardClass={cardClass}
          onReload={reload}
          onChanged={onChanged}
        />
      )}
    </>
  );
}
