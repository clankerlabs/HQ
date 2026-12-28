// src/app/Settings.tsx -- Settings, behind your name at the top of Home: the account, the integrations
// (one card for each your agents and this app use with your account), notifications, the appearance, your
// teams, and what this app is and whether it is connected. Boards are not here (the board's name at the top
// of Home is their menu), and neither is an agent (Agents). The consent page's return (`?connected=`,
// `?connect_error=`) lands here.

import { LogOut, Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { Segmented } from '@clankerlabs/common/ui';
import { Switch } from '@clankerlabs/common/ui';
import { LOGIN, CHAT, DETAILS, DOCS_URL, SETTINGS } from '@/copy.ts';
import { notifyState, type NotifyState } from '@/notify-state.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Dot, Who } from '@/chat/Identity.tsx';
import { useApp } from './AppContext.tsx';
import { Connections } from './Connections.tsx';
import { GatewaysCard } from './Gateways.tsx';
import { enableNotifications, mustInstall, notificationPermission } from './hooks.ts';
import { usePushOn } from './push.ts';
import { KeyValue, Page, Screen, Section } from './Screen.tsx';
import { APPEARANCE_MODES, useAppearance, type Appearance } from './theme.ts';

const MODE_ICON: Record<Appearance, LucideIcon> = { system: Monitor, dark: Moon, light: Sun };

const NOTIFY_HINT: Record<NotifyState, string> = {
  install: SETTINGS.notificationsInstall,
  unsupported: SETTINGS.notificationsNone,
  blocked: SETTINGS.notificationsBlocked,
  off: SETTINGS.notificationsHint,
  ask: SETTINGS.notificationsAsk,
  on: SETTINGS.notificationsHint,
};

export function Settings() {
  const { settings, config, workspace, remember, me, signOut } = useApp();
  const { live, board } = useChat();
  const notify = notifyState(settings && settings.notifications, notificationPermission(), mustInstall());
  const closed = usePushOn();
  const [mode, setMode] = useAppearance();

  return (
    <Screen title={CHAT.settings} testID="settings">
      <Page narrow>
          {me ? (
            <Section title={SETTINGS.account} testID="account">
              <div className="flex items-center gap-3">
                <Who id={me.login} size="size-12" />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="label text-muted-foreground">{LOGIN.signedInAs}</span>
                  <span className="truncate font-mono text-success" data-testid="account-login">{`@${me.login}`}</span>
                </div>
                <Button variant="destructive" size="sm" data-testid="sign-out" onClick={() => signOut()}>
                  <LogOut />
                  {LOGIN.signOut}
                </Button>
              </div>
            </Section>
          ) : null}

          {me ? <Connections /> : null}

          <Section title={SETTINGS.notifications}>
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="notifications" className="flex-col items-start gap-1 font-normal">
                <span className="text-sm font-medium">{SETTINGS.notificationsLabel}</span>
                <span className="text-xs text-muted-foreground" data-testid="notifications-hint">
                  {notify === 'on' && closed ? SETTINGS.notificationsClosed : NOTIFY_HINT[notify]}
                </span>
              </Label>
              <Switch
                id="notifications"
                data-testid="notifications"
                data-notify={notify}
                checked={notify === 'on'}
                disabled={notify === 'install' || notify === 'blocked' || notify === 'unsupported'}
                onCheckedChange={(on) => (on ? enableNotifications(remember) : remember({ notifications: 'off' }))}
              />
            </div>
          </Section>

          <Section title={SETTINGS.appearance}>
            <Segmented grid label={SETTINGS.appearance} testID="appearance" value={mode} onChange={setMode} options={APPEARANCE_MODES.map((m) => ({ value: m, label: SETTINGS.appearanceModes[m], icon: MODE_ICON[m] }))} />
          </Section>

          <GatewaysCard />

          <Section title={SETTINGS.about} testID="about">
            <p className="text-sm text-subtle-foreground">{SETTINGS.aboutBody}</p>
            {DOCS_URL ? (
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="link-action self-start">{SETTINGS.docs}</a>
            ) : null}
            <div className="flex items-center gap-2">
              <Dot status={live.live ? 'active' : 'away'} />
              <span className="text-sm" data-testid="session-live">{live.live ? SETTINGS.statusLive : SETTINGS.statusOff}</span>
            </div>
            <details data-testid="status-details">
              <summary className="label cursor-pointer text-muted-foreground select-none">{SETTINGS.details}</summary>
              <div className="mt-3 flex flex-col gap-2">
                <KeyValue k={DETAILS.settings.board} v={board || '(none)'} testID="session-board" />
                <KeyValue k={DETAILS.settings.id} v={workspace || '(none)'} testID="session-workspace" />
                <KeyValue k={DETAILS.settings.address} v={(config && config.server) || 'this app'} />
              </div>
            </details>
          </Section>
      </Page>
    </Screen>
  );
}
