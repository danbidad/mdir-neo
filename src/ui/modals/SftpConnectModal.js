import { TextEditorBuffer } from '../../core/text-editor-buffer.js';
import { parseDirectSftpTarget } from '../../core/ssh-config.js';
import { fitText } from '../layout.js';

/**
 * Shift+N SFTP Connection Modal (Spec 10 D1):
 * - Unified list: ~/.ssh/config hosts + mm sftpProfiles + direct input (user@host:port/path)
 * - Workspace slot assignment: 0 (default) or 1..7 (auto-registers bookmark on connect)
 */
export class SftpConnectController {
  constructor({ sshHosts = [], savedProfiles = [], defaultSlot = '0' } = {}) {
    this.items = [
      ...savedProfiles.map(p => ({ ...p, source: 'profile' })),
      ...sshHosts.map(h => ({ ...h, source: 'ssh_config' })),
      { source: 'direct', name: '+ 새 연결 직접 입력 (user@host:port/path)' },
    ];
    this.cursor = 0;
    this.targetSlot = String(defaultSlot ?? '0'); // '0' | '1'..'7'
    this.directMode = false;
    this.directEditor = new TextEditorBuffer('', { multiline: false });
    this.passwordMode = false;
    this.passwordInput = '';
    this.pendingProfile = null;
  }

  cycleSlot(delta = 1) {
    const slots = ['0', '1', '2', '3', '4', '5', '6', '7'];
    const idx = slots.indexOf(this.targetSlot);
    this.targetSlot = slots[(idx + delta + slots.length) % slots.length];
  }

  /**
   * Handle key event. Returns `{ action: 'none' | 'cancel' | 'connect', profile?, slot?, password? }`.
   */
  handleKey(ev) {
    if (!ev) return { action: 'none' };

    if (this.passwordMode) {
      if (ev.key === 'escape') {
        this.passwordMode = false;
        this.passwordInput = '';
        return { action: 'none' };
      }
      if (ev.key === 'enter') {
        const password = this.passwordInput;
        const profile = this.pendingProfile;
        this.passwordMode = false;
        this.passwordInput = '';
        return { action: 'connect', profile, slot: this.targetSlot, password };
      }
      if (ev.key === 'backspace') {
        this.passwordInput = this.passwordInput.slice(0, -1);
      } else if (ev.text && !ev.ctrl && !ev.alt) {
        this.passwordInput += ev.text;
      }
      return { action: 'none' };
    }

    if (this.directMode) {
      if (ev.key === 'escape') {
        this.directMode = false;
        return { action: 'none' };
      }
      if (ev.key === 'enter') {
        const parsed = parseDirectSftpTarget(this.directEditor.getText());
        if (!parsed) return { action: 'none' };
        return { action: 'connect', profile: parsed, slot: this.targetSlot };
      }
      this.directEditor.handleKey(ev);
      return { action: 'none' };
    }

    if (ev.key === 'escape') return { action: 'cancel' };
    if (ev.key === 'up') {
      this.cursor = (this.cursor - 1 + this.items.length) % this.items.length;
      return { action: 'none' };
    }
    if (ev.key === 'down') {
      this.cursor = (this.cursor + 1) % this.items.length;
      return { action: 'none' };
    }
    if (ev.key === 'left') { this.cycleSlot(-1); return { action: 'none' }; }
    if (ev.key === 'right' || ev.key === 'tab') { this.cycleSlot(1); return { action: 'none' }; }
    if (/^[0-7]$/.test(ev.key) && !ev.ctrl && !ev.alt) {
      this.targetSlot = ev.key;
      return { action: 'none' };
    }
    if (ev.key === 'enter') {
      const selected = this.items[this.cursor];
      if (!selected) return { action: 'none' };
      if (selected.source === 'direct') {
        this.directMode = true;
        return { action: 'none' };
      }
      return { action: 'connect', profile: selected, slot: this.targetSlot };
    }
    return { action: 'none' };
  }

  requestPassword(profile) {
    this.pendingProfile = profile;
    this.passwordMode = true;
    this.passwordInput = '';
  }
}

export function renderSftpConnectModal(buffer, ctrl, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const boxW = Math.min(width - 4, 68);
  const boxH = Math.min(height - 2, Math.max(12, ctrl.items.length + 8));
  const bx = Math.max(1, Math.floor((width - boxW) / 2));
  const by = Math.max(1, Math.floor((height - boxH) / 2));

  const accentFg = theme.modalTitleBg && theme.modalTitleBg !== theme.modalBg
    ? theme.footerHighlight
    : theme.modalTitleFg;
  const fillStyle = { fg: theme.modalFg, bg: theme.modalBg };
  const borderStyle = { fg: theme.sftpBorder, bg: theme.modalBg };
  const titleStyle = { fg: theme.modalTitleFg, bg: theme.modalTitleBg ?? theme.modalBg, bold: true, inverse: Boolean(noColor) };
  const accentStyle = { fg: accentFg, bg: theme.modalBg, bold: true };
  const selStyle = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle, borderStyle, boxType: 'single', title: 'Network Connect', titleStyle, titleHotkey: 'N', ascii, shadow: true,
  });

  // Slot selector row
  const slotLabel = ctrl.targetSlot === '0'
    ? '[0:SFTP] (기본 SFTP 작업공간)'
    : `[${ctrl.targetSlot}:SFTP] (${ctrl.targetSlot}번 북마크 자동 등록)`;
  buffer.drawText(bx + 2, by + 2, fitText(`할당 슬롯 (←→ / 0~7): ${slotLabel}`, boxW - 4).text, accentStyle, boxW - 4);

  if (ctrl.passwordMode) {
    buffer.drawText(bx + 2, by + 4, `비밀번호 입력 (${ctrl.pendingProfile?.host}):`, fillStyle, boxW - 4);
    const mask = '*'.repeat(ctrl.passwordInput.length);
    buffer.fillRect(bx + 2, by + 5, boxW - 4, 1, { fg: theme.modalInputFg, bg: theme.modalInputBg });
    buffer.drawText(bx + 2, by + 5, mask, { fg: theme.modalInputFg, bg: theme.modalInputBg }, boxW - 4);
    buffer.drawText(bx + 2, by + boxH - 2, 'Enter 연결 · Esc 취소 (비밀번호는 디스크에 저장되지 않습니다)', accentStyle, boxW - 4);
    return { visible: true, x: bx + 2 + Math.min(boxW - 5, mask.length), y: by + 5 };
  }

  if (ctrl.directMode) {
    buffer.drawText(bx + 2, by + 4, '접속 주소 입력 (예: user@server.example.com:22/var/www):', fillStyle, boxW - 4);
    const val = ctrl.directEditor.getText();
    buffer.fillRect(bx + 2, by + 5, boxW - 4, 1, { fg: theme.modalInputFg, bg: theme.modalInputBg });
    buffer.drawText(bx + 2, by + 5, fitText(val, boxW - 4).text, { fg: theme.modalInputFg, bg: theme.modalInputBg }, boxW - 4);
    buffer.drawText(bx + 2, by + boxH - 2, 'Enter 연결 · Esc 목록 복귀', accentStyle, boxW - 4);
    return { visible: true, x: bx + 2 + Math.min(boxW - 5, ctrl.directEditor.cursor.col), y: by + 5 };
  }

  const listH = Math.max(1, boxH - 6);
  const scroll = Math.max(0, ctrl.cursor - Math.floor(listH / 2));
  for (let i = 0; i < listH; i++) {
    const idx = scroll + i;
    if (idx >= ctrl.items.length) break;
    const item = ctrl.items[idx];
    const y = by + 4 + i;
    const isSel = idx === ctrl.cursor;
    const tag = item.source === 'ssh_config' ? '[SSH] ' : item.source === 'profile' ? '[저장] ' : '';
    const detail = item.host ? `${item.name} (${item.username ? item.username + '@' : ''}${item.host}:${item.port})` : item.name;
    if (isSel) buffer.fillRect(bx + 1, y, boxW - 2, 1, selStyle);
    buffer.drawText(bx + 2, y, fitText(tag + detail, boxW - 4).text, isSel ? selStyle : fillStyle, boxW - 4);
  }

  buffer.drawText(bx + 2, by + boxH - 2, fitText('↑↓ 선택  ←→/0~7 슬롯 지정  Enter 연결  Esc 취소', boxW - 4).text, accentStyle, boxW - 4);
  return null;
}
