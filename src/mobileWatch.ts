import { KEY_PRIORITY, onGlobalKeydown } from "./keyboard";
import { localApi } from "./localApi";
import { escapeHtml } from "./utils";

/**
 * Desktop-only entry point: fetches a QR code that pairs a phone with this
 * machine. LAN mode is opt-in on the server, so the dialog explains how to turn
 * it on instead of silently failing.
 */
export function createPhoneWatchButton(signal: AbortSignal): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "local-text-btn local-phone-btn";
  button.innerHTML = `<span aria-hidden="true">▦</span><span>手机观看</span>`;
  button.title = "扫码在手机上观看电脑里的视频";
  button.addEventListener("click", () => void openPhoneDialog(signal), { signal });
  return button;
}

async function openPhoneDialog(signal: AbortSignal): Promise<void> {
  document.querySelector(".local-phone-backdrop")?.remove();

  const backdrop = document.createElement("div");
  backdrop.className = "local-phone-backdrop";
  backdrop.innerHTML = `
    <div class="local-phone-dialog" role="dialog" aria-modal="true" aria-label="手机观看">
      <div class="local-phone-head">
        <strong>手机观看</strong>
        <button type="button" class="local-icon-btn local-phone-close" aria-label="关闭">✕</button>
      </div>
      <div class="local-phone-body"><p class="local-phone-hint">正在获取局域网信息…</p></div>
    </div>
  `;
  document.body.append(backdrop);

  let unregisterKey: (() => void) | null = null;
  const close = () => {
    // Drop the high-priority Escape handler as soon as the dialog is gone,
    // otherwise it would keep swallowing Escape meant for the player/page.
    unregisterKey?.();
    backdrop.remove();
  };
  backdrop.querySelector(".local-phone-close")?.addEventListener("click", close, {
    signal,
  });
  backdrop.addEventListener(
    "click",
    (event) => {
      if (event.target === backdrop) close();
    },
    { signal }
  );
  // Highest priority: Escape closes only the dialog and is consumed, so the
  // player underneath never sees it and the page is not navigated away.
  unregisterKey = onGlobalKeydown(
    (event) => {
      if (event.key === "Escape") {
        close();
        return true;
      }
      return false;
    },
    KEY_PRIORITY.OVERLAY,
    signal
  );
  signal.addEventListener("abort", close, { once: true });

  const body = backdrop.querySelector<HTMLElement>(".local-phone-body");
  if (!body) return;

  try {
    const [lan, qr] = await Promise.all([localApi.lan(), localApi.phoneQr()]);
    if (signal.aborted) return;
    if (!lan.enabled) {
      body.innerHTML = `
        <p class="local-phone-hint">当前服务只允许本机访问。要扫码观看，需要显式开启局域网模式：</p>
        <code class="local-phone-code">npm run dev:lan</code>
        <p class="local-phone-note">生产模式用 <code>npm run start:lan</code>。停止当前服务后再执行，手机需与电脑连接同一个 Wi-Fi。</p>
      `;
      return;
    }
    body.innerHTML = `
      <img class="local-phone-qr" src="${qr.dataUrl}" alt="扫码观看" />
      <p class="local-phone-hint">用手机相机或微信扫一扫，打开后即可观看电脑里的视频。</p>
      <code class="local-phone-code">${escapeHtml(qr.url)}</code>
      <p class="local-phone-note">手机需与电脑连接同一个 Wi-Fi。首次扫码后 30 天内无需重复扫码；若打不开，请允许 Node.js 通过 Windows 防火墙。</p>
    `;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    body.innerHTML = `<p class="local-phone-error">${escapeHtml(message)}</p>`;
  }
}
