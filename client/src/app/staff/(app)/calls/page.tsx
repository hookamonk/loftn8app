"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ackStationCall,
  isNoAnswer,
  isNoShift,
  listCalls,
  listStationCalls,
  updateCallStatus,
  type StaffCall,
  type StationCallRow,
} from "@/lib/staffApi";
import { usePolling } from "@/lib/usePolling";
import { useLatestLoad } from "@/lib/useLatestLoad";
import { useToast } from "@/providers/toast";
import { useScreenRefresh } from "@/lib/staffScreenRefresh";
import { emitStaffLiveSync } from "@/lib/staffLiveSync";
import { WaitBadge, TONE_BORDER, waitInfo, queueCardBase } from "@/lib/staffQueue";

/**
 * Service calls only — hookah, free-text messages and "bring me the bill".
 * A guest asking to ORDER is not a call: it lands in the Orders tab instead.
 * On top: «Кухня / Бар зовёт официанта» — «Иду» tells the station someone is coming.
 *
 * One list, one button: tap «Принять» and the card is gone.
 */

const TYPE_CHIP: Record<StaffCall["type"], string> = {
  HOOKAH: "bg-fuchsia-500/20 text-fuchsia-200",
  BILL: "bg-emerald-500/20 text-emerald-200",
  HELP: "bg-amber-500/20 text-amber-200",
};

const TYPE_LABEL: Record<StaffCall["type"], string> = {
  HOOKAH: "Кальян",
  BILL: "Оплата",
  HELP: "Сообщение",
};

const card =
  "rounded-3xl border border-white/10 bg-white/[0.05] p-3.5";
const btnPrimary =
  "h-11 w-full rounded-xl bg-white text-sm font-semibold text-black transition active:scale-[0.99] disabled:opacity-50";

export default function StaffCallsPage() {
  const { push } = useToast();

  const [calls, setCalls] = useState<StaffCall[]>([]);
  const [stationCalls, setStationCalls] = useState<StationCallRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  // Some answer came (the calls, or "no shift").
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);

  const latest = useLatestLoad();

  // Cards taken off by a tap ("call:<id>", "station:<name>"). Every answer
  // leaves them out until the read made after the server's answer is applied:
  // a read that left before it would bring the card back.
  const takenRef = useRef(new Set<string>());

  const load = useCallback(async (opts?: { fresh?: boolean; settles?: string }) => {
    const seq = latest.begin();
    const fetchOpts = opts?.fresh ? { fresh: true } : undefined;
    const [result, fromStations] = await Promise.all([listCalls("NEW", fetchOpts), listStationCalls(fetchOpts)]);
    if (!latest.accept(seq)) return result;
    if (opts?.settles) takenRef.current.delete(opts.settles);
    const taken = takenRef.current;

    // No open shift: nothing to answer — empty lists, no error.
    if (isNoShift(result)) {
      setLoaded(true);
      setErr(null);
      setCalls([]);
      setStationCalls([]);
      return result;
    }

    if (fromStations.ok) setStationCalls(fromStations.data.calls.filter((c) => !taken.has(`station:${c.station}`)));

    if (!result.ok) {
      setErr(result.error);
      return result;
    }

    setLoaded(true);
    setErr(null);
    setCalls(result.data.calls.filter((c) => !taken.has(`call:${c.id}`)));
    return result;
  }, [latest]);

  usePolling(
    async () => {
      const result = await load();
      // No answer: the poll backs off until the server is back.
      if (!result.ok && isNoAnswer(result)) throw new Error(result.error);
    },
    { activeMs: 8000, idleMs: 20000, maxBackoffMs: 15_000 }
  );

  // Alerts: the shell refreshes this screen with fresh data, then sounds.
  useScreenRefresh(() => load({ fresh: true }));

  // Longest wait on top.
  const sorted = useMemo(
    () => [...calls].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    [calls]
  );

  // The screen is read again once the server has answered; until that read
  // is applied the card stays off (takenRef).
  const reloadAfter = async (key: string) => {
    try {
      await load({ fresh: true, settles: key });
    } finally {
      takenRef.current.delete(key);
    }
  };

  // «Иду» to the kitchen / bar: closed for everybody, the station sees it.
  // The card is gone at once.
  const going = async (call: StationCallRow) => {
    const key = `station:${call.station}`;
    setBusyId(call.lastId);
    takenRef.current.add(key);
    latest.invalidate();
    setStationCalls((current) => current.filter((c) => c.station !== call.station));
    const result = await ackStationCall(call.station);
    latest.invalidate();
    setBusyId(null);
    if (!result.ok) {
      // Not taken: the next read shows the card again if it is still open.
      takenRef.current.delete(key);
      push({ kind: "error", title: "Ошибка", message: result.error });
    } else emitStaffLiveSync("station-call-acked");
    await reloadAfter(key);
  };

  const accept = async (call: StaffCall) => {
    const key = `call:${call.id}`;
    setBusyId(call.id);
    takenRef.current.add(key);
    latest.invalidate();
    setCalls((current) => current.filter((c) => c.id !== call.id));

    const result = await updateCallStatus(call.id, "DONE");
    latest.invalidate();
    setBusyId(null);

    if (!result.ok) {
      takenRef.current.delete(key);
      push({ kind: "error", title: "Ошибка", message: result.error });
      await reloadAfter(key);
      return;
    }

    emitStaffLiveSync("call-accepted");
    await reloadAfter(key);
  };

  return (
    <div>
      <div className={card}>
        <div className="flex items-start justify-between gap-3">
          <div className="text-xl font-semibold text-white">Вызовы</div>
          {calls.length + stationCalls.length > 0 ? (
            <span className="shrink-0 rounded-full bg-white px-2.5 py-0.5 text-[11px] font-bold text-black">
              {calls.length + stationCalls.length}
            </span>
          ) : null}
        </div>

        {err ? (
          <div className="mt-3 rounded-2xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-200">
            {err}
          </div>
        ) : null}
      </div>

      {!loaded && !err ? <div className="mt-4 text-sm text-white/60">Загрузка…</div> : null}

      <div className="mt-4 space-y-3">
        {stationCalls.map((call) => (
          <div key={call.station} className={`${queueCardBase} border-amber-400/60 bg-amber-400/[0.08]`}>
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-lg font-semibold text-white">{call.who} зовёт официанта</div>
              <WaitBadge createdAt={call.since} now={now} />
              {call.count > 1 ? (
                <span className="rounded-full bg-amber-400/25 px-2 py-0.5 text-[11px] font-semibold text-amber-100">
                  ×{call.count}
                </span>
              ) : null}
            </div>
            <button className={`${btnPrimary} mt-3`} disabled={busyId === call.lastId} onClick={() => void going(call)}>
              Иду
            </button>
          </div>
        ))}

        {sorted.map((call) => (
          <div
            key={call.id}
            className={`${queueCardBase} ${TONE_BORDER[waitInfo(call.createdAt, now).tone]}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="text-lg font-semibold text-white">Стол {call.table.code}</div>
                  <WaitBadge createdAt={call.createdAt} now={now} />
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${TYPE_CHIP[call.type]}`}
                  >
                    {TYPE_LABEL[call.type]}
                  </span>
                  <span className="text-sm text-white/55">
                    {call.session?.user ? call.session.user.name : "Гость без аккаунта"}
                  </span>
                </div>
              </div>
            </div>

            {call.message ? (
              <div className="mt-3 rounded-2xl border border-white/10 bg-black/20 p-3 text-sm text-white/85">
                {call.message}
              </div>
            ) : null}

            <button
              className={`${btnPrimary} mt-4`}
              disabled={busyId === call.id}
              onClick={() => void accept(call)}
            >
              Принять
            </button>
          </div>
        ))}

        {loaded && !err && sorted.length === 0 && stationCalls.length === 0 ? (
          <div className={`${card} text-sm text-white/60`}>Новых вызовов нет.</div>
        ) : null}
      </div>
    </div>
  );
}
