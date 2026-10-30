import { useEffect, useRef, useState } from "react";
import { type Api, ApiError } from "../api";
import { useLoad } from "../load";
import { saveError } from "../saveError";
import { cardDetails, cardPrice, planDetails, planPrice, subStatus } from "../subscription";
import { confirmDialog, hapticResult, openInvoice, openPage, openPayment, tap } from "../telegram";
import type { SubPlan } from "../types";
import { ErrorCard, Loading } from "./States";
import { Sheet } from "./Sheet";

const PERKS = [
  "Безлимит голосовых и вопросов «спроси свою жизнь»",
  "Чек по фото — сразу трата с суммой, магазином и датой",
  "Регулярные платежи: напомню за день до списания",
  "Прогноз трат до конца месяца",
  "Повторяющиеся дела и встречи",
  "Встречи и дела в календаре iPhone и Google",
  "Заморозка серии и статистика привычек",
  "Выгрузка в Excel с графиками",
  "Итоги недели по воскресеньям",
  "Темы и цвет оформления",
];

/** Пока ждём оплату Platega, опрашиваем сервер так часто и столько. */
const POLL_MS = 4000;
const POLL_FOR_MS = 5 * 60_000;
const key = (s: { status: string; pro_until: string | null; autorenew?: boolean }) => `${s.status}|${s.pro_until}|${!!s.autorenew}`;

/**
 * Тарифы Pro. Карта и СБП — Platega: страница оплаты открывается в браузере, Pro включает её колбэк,
 * поэтому шторка тихо опрашивает сервер, пока статус не изменится. Звёзды — счёт Telegram, зачисляет бот.
 */
export function SubscriptionSheet({ api, onClose, onChanged }: { api: Api; onClose: () => void; onChanged: () => void }) {
  const [quiet, setQuiet] = useState(0);
  const { data, error, loading, reload } = useLoad(() => api.subscription(), [api], quiet);
  const [busy, setBusy] = useState<SubPlan["id"] | "cancel" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // статус до перехода к оплате: как только он изменится — оплата дошла
  const [waitingFrom, setWaitingFrom] = useState<string | null>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    if (waitingFrom === null) return;
    const poll = () => setQuiet((n) => n + 1);
    const onVisible = () => { if (document.visibilityState === "visible") poll(); };
    document.addEventListener("visibilitychange", onVisible);
    const t = setInterval(poll, POLL_MS);
    const stop = setTimeout(() => setWaitingFrom(null), POLL_FOR_MS);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(t);
      clearTimeout(stop);
    };
  }, [waitingFrom]);

  useEffect(() => {
    if (waitingFrom === null || !data || key(data) === waitingFrom) return;
    setWaitingFrom(null);
    hapticResult(true);
    setNote(data.autorenew ? "Автоплатёж подключён, Pro включён. Спасибо!" : "Оплата прошла, Pro включён. Спасибо!");
    changed.current();
  }, [data, waitingFrom]);

  const autopay = data?.methods?.autopay ?? false;

  async function payByCard(plan: SubPlan) {
    tap();
    setBusy(plan.id);
    setNote(null);
    try {
      const { url } = await api.cardCheckout(plan.id);
      if (data) setWaitingFrom(key(data));
      openPayment(url);
      setNote(autopay && plan.id === "month"
        ? "Введи почту и подтверди подписку в приложении банка. Pro включится сам после первого списания — можно вернуться сюда."
        : "Оплати на открывшейся странице. Pro включится сам, как только платёж пройдёт, — можно вернуться сюда.");
    } catch (e) {
      hapticResult(false);
      if (e instanceof ApiError && e.status === 409) {
        setNote("Этот тариф сейчас не купить — обновил список.");
        reload();
      } else {
        setNote(saveError(e));
      }
    } finally {
      setBusy(null);
    }
  }

  async function cancelAutorenew() {
    if (!await confirmDialog("Отключить автопродление? Pro останется до конца оплаченного месяца.")) return;
    setBusy("cancel");
    setNote(null);
    try {
      await api.cancelAutorenew();
      hapticResult(true);
      setNote("Автопродление отключено — больше списаний не будет.");
      setQuiet((n) => n + 1);
      onChanged();
    } catch (e) {
      hapticResult(false);
      setNote(saveError(e));
    } finally {
      setBusy(null);
    }
  }

  async function buy(plan: SubPlan) {
    tap();
    setBusy(plan.id);
    setNote(null);
    try {
      const { url } = await api.invoice(plan.id);
      const status = await openInvoice(url);
      if (status === "paid") {
        hapticResult(true);
        setNote("Оплата прошла — Pro включится через пару секунд.");
        setTimeout(() => { reload(); onChanged(); }, 2500);
      } else if (status === "failed") {
        hapticResult(false);
        setNote("Оплата не прошла. Попробуй ещё раз.");
      }
    } catch (e) {
      hapticResult(false);
      if (e instanceof ApiError && e.status === 409) {
        setNote("Места Founder закончились — остались месяц и год.");
        reload();
      } else {
        setNote(saveError(e));
      }
    } finally {
      setBusy(null);
    }
  }

  const st = data ? subStatus(data) : null;
  return (
    <Sheet title="B&T Planner Pro" busy={busy !== null} onClose={onClose}>
      {loading && !data && <Loading />}
      {!!error && !data && <ErrorCard onRetry={reload} />}
      {data && st && (
        <>
          <div className="field"><span>Сейчас</span></div>
          <div className="row-title">{st.title}</div>
          <div className="card-foot">{st.hint}</div>

          <div className="field" style={{ marginTop: 20 }}><span>Что даёт Pro</span></div>
          <ul className="sub" style={{ margin: "4px 0 0", paddingLeft: 18 }}>
            {PERKS.map((p) => <li key={p}>{p}</li>)}
          </ul>

          {data.status !== "lifetime" && (data.methods?.card ?? false) && (
            <>
              <div className="field" style={{ marginTop: 20 }}><span>Картой или СБП</span></div>
              {data.plans.filter((p) => !(autopay && p.id === "month" && data.autorenew)).map((p) => (
                <button type="button" key={p.id} className={p.id === "month" ? "btn wide block plan" : "btn ghost wide plan"}
                  style={{ marginTop: 8 }} disabled={busy !== null} onClick={() => void payByCard(p)}>
                  {busy === p.id ? "Открываю оплату…" : `${p.title} — ${cardPrice(p, autopay)}`}
                  {busy !== p.id && <span className="plan-note">{cardDetails(p, autopay)}</span>}
                </button>
              ))}
              {data.autorenew && (
                <button type="button" className="btn ghost wide" style={{ marginTop: 8 }} disabled={busy !== null}
                  onClick={() => void cancelAutorenew()}>
                  {busy === "cancel" ? "Отключаю…" : "Отключить автопродление"}
                </button>
              )}
            </>
          )}
          {data.status !== "lifetime" && (data.methods?.stars ?? true) && (
            <>
              <div className="field" style={{ marginTop: 20 }}>
                <span>{data.methods?.card ? "Или звёздами Telegram" : "Тарифы"}</span>
              </div>
              {data.plans.map((p) => (
                <button type="button" key={p.id}
                  className={p.id === "month" && !data.methods?.card ? "btn wide block plan" : "btn ghost wide plan"}
                  style={{ marginTop: 8 }} disabled={busy !== null} onClick={() => void buy(p)}>
                  {busy === p.id ? "Открываю оплату…" : `${p.title} — ${data.methods?.card ? `${p.stars} ⭐` : planPrice(p)}`}
                  {busy !== p.id && (
                    <span className="plan-note">
                      {data.methods?.card ? (p.recurring ? "автопродление в Telegram" : "разово") : planDetails(p)}
                    </span>
                  )}
                </button>
              ))}
            </>
          )}
          {data.status !== "lifetime" && (
            <div className="card-foot">
              {data.methods?.card
                ? (autopay
                  ? "Месяц картой — автоплатёж по СБП, отключить можно здесь же."
                  : "Картой и СБП — разовая оплата, без автопродления.") +
                  " К цене добавляется комиссия платёжной системы — точную сумму покажет страница оплаты." +
                  (data.methods.stars ? " Месяц звёздами продлевается сам — отменить в настройках Telegram." : "")
                : "Сейчас оплата звёздами Telegram, картой и СБП — скоро. Месяц продлевается сам — отменить можно в любой момент в настройках Telegram."}
              {" "}Оплачивая, ты принимаешь{" "}
              <button type="button" className="link" onClick={() => openPage("terms.html")}>пользовательское соглашение</button>.
            </div>
          )}
          {note && <div className="sub">{note}</div>}
          <div className="card-foot" style={{ marginTop: 20 }}>
            <button type="button" className="link" onClick={() => openPage("pricing.html")}>Тарифы</button>
            {" · "}
            <button type="button" className="link" onClick={() => openPage("terms.html")}>Соглашение</button>
            {" · "}
            <button type="button" className="link" onClick={() => openPage("privacy.html")}>Конфиденциальность</button>
          </div>
        </>
      )}
    </Sheet>
  );
}
