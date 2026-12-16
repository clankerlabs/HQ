// src/app/Settings.tsx -- You: the account, the permissions (one card per
// service your agents and this app use with your account), notifications, the
// appearance, whether the app is connected, and what this app is in a line. A
// tab root. Boards are not here (the board's name at the top of Home is their
// menu). The consent page's return (`?connected=`, `?connect_error=`) lands here.

import { LogOut, Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { Segmented } from '@clankerlabs/common/ui';
import { Switch } from '@clankerlabs/common/ui';
import { LOGIN, CHAT, DETAILS, DOCS_URL, SETTINGS } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Dot, Who } from '@/chat/Identity.tsx';
import { useApp } from './AppContext.tsx';
import { Connections } from './Connections.tsx';
import { GatewaysCard } from './Gateways.tsx';
import { enableNotifications, notificationPermission } from './hooks.ts';
import { KeyValue, Page, Screen, Section } from './Screen.tsx';
import { APPEARANCE_MODES, useAppearance, type Appearance } from './theme.ts';

const MODE_ICON: Record<Appearance, LucideIcon> = { system: Monitor, dark: Moon, light: Sun };

export function Settings() {
  const { settings, config, workspace, remember, me, signOut } = useApp();
  const { live, board } = useChat();
  const notifications = (settings && settings.notifications) || 'on';
  const permission = notificationPermission();
  const [mode, setMode] = useAppearance();

  return (
    <Screen title={CHAT.settings} back={null} testID="settings">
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
                <span className="text-xs text-muted-foreground">
                  {permission === 'denied' ? SETTINGS.notificationsBlocked : permission === 'unsupported' ? SETTINGS.notificationsNone : SETTINGS.notificationsHint}
                </span>
              </Label>
              <Switch
                id="notifications"
                data-testid="notifications"
                checked={notifications === 'on'}
                onCheckedChange={(on) => (on ? enableNotifications(remember) : remember({ notifications: 'off' }))}
              />
            </div>
          </Section>

          <GatewaysCard />

          <Section title={SETTINGS.appearance}>
            <Segmented grid label={SETTINGS.appearance} testID="appearance" value={mode} onChange={setMode} options={APPEARANCE_MODES.map((m) => ({ value: m, label: m, icon: MODE_ICON[m] }))} />
          </Section>

          <Section title={SETTINGS.status} testID="connection">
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

          <Section title={SETTINGS.about}>
            <p className="text-sm text-subtle-foreground">{SETTINGS.aboutBody}</p>
            {DOCS_URL ? (<a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="link-action self-start">
              {SETTINGS.docs}
            </a>) : null}
          </Section>
      </Page>
    </Screen>
  );
}
