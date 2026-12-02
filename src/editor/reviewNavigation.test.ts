import { describe, expect, it } from 'vitest';
import { plainTabKey, ReviewJumpTracker } from './reviewNavigation';

describe('ReviewJumpTracker', () => {
  const fileA = 'file:///repo/a.go';
  const fileB = 'file:///repo/b.go';
  const fileC = 'file:///repo/c.go';

  it('从 Redline diff 跳转到未打开的有 diff 文件时，升级为 diff 界面并保留精确跳转位置', () => {
    const tracker = new ReviewJumpTracker();
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 20,
        character: 4,
      },
      true,
      1000,
    );

    const keyB = plainTabKey(fileB, 1);
    tracker.recordTabsChanged({ openedPlainTabKeys: [keyB], closedPlainTabKeys: [], now: 1010 });
    tracker.recordActiveEditor(undefined, false, 1012);
    const pending = tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 0,
        character: 0,
      },
      true,
      1020,
    );
    expect(pending?.newlyOpenedTab).toBe(true);

    const readyNow = tracker.recordSelectionChange({
      uri: fileB,
      line: 49,
      character: 5,
      origin: 'command',
    });
    expect(readyNow).toBe(true);

    expect(tracker.takeReadyRedirect()).toEqual({
      uri: fileB,
      tabKey: keyB,
      viewColumn: 1,
      line: 49,
      character: 5,
      closePlainTabIfStillOpen: true,
    });
  });

  it('即使 onActiveEditor 比 onTabsChanged 更早到达，也能识别为新打开的普通 tab', () => {
    const tracker = new ReviewJumpTracker();
    tracker.seedOpenPlainTabs([plainTabKey(fileC, 1)]);
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 10,
        character: 2,
      },
      true,
      1000,
    );

    const keyB = plainTabKey(fileB, 1);
    const pending = tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 32,
        character: 6,
      },
      true,
      1010,
    );
    expect(pending?.newlyOpenedTab).toBe(true);

    tracker.recordTabsChanged({ openedPlainTabKeys: [keyB], closedPlainTabKeys: [], now: 1015 });
    expect(tracker.takeReadyRedirect()).toEqual({
      uri: fileB,
      tabKey: keyB,
      viewColumn: 1,
      line: 32,
      character: 6,
      closePlainTabIfStillOpen: true,
    });
  });

  it('目标文件原本已打开为普通 tab，但通过命令跳转改变光标位置时，也进入 diff 界面且不关闭原普通 tab', () => {
    const tracker = new ReviewJumpTracker();
    const keyB = plainTabKey(fileB, 1);
    tracker.seedOpenPlainTabs([keyB]);

    // 之前看过普通文件 fileB，停在第 10 行
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 10,
        character: 0,
      },
      true,
      1000,
    );

    // 切到 fileA 的 Redline diff
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 15,
        character: 2,
      },
      true,
      2000,
    );

    // 从 fileA diff 按 F12 跳到 fileB 的第 88 行
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 87,
        character: 3,
      },
      true,
      3000,
    );

    expect(tracker.takeReadyRedirect()).toEqual({
      uri: fileB,
      tabKey: keyB,
      viewColumn: 1,
      line: 87,
      character: 3,
      closePlainTabIfStillOpen: false,
    });
  });

  it('关闭 Redline diff 后自然回到原本已打开的普通文件（光标未跳变）时，不误劫持', () => {
    const tracker = new ReviewJumpTracker();
    const keyB = plainTabKey(fileB, 1);
    tracker.seedOpenPlainTabs([keyB]);

    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 10,
        character: 0,
      },
      true,
      1000,
    );

    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 15,
        character: 2,
      },
      true,
      2000,
    );

    // 关闭 diff tab 后回到 fileB，光标仍在 (10, 0)
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 10,
        character: 0,
      },
      true,
      3000,
    );

    expect(tracker.takeReadyRedirect()).toBeUndefined();
  });

  it('从 Redline diff 切回同一个文件的普通编辑器（如点右上角打开文件）时，不拦截', () => {
    const tracker = new ReviewJumpTracker();
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 15,
        character: 2,
      },
      true,
      1000,
    );

    const keyA = plainTabKey(fileA, 1);
    tracker.recordTabsChanged({ openedPlainTabKeys: [keyA], closedPlainTabKeys: [], now: 1010 });
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileA,
        tabKey: keyA,
        viewColumn: 1,
        line: 15,
        character: 2,
      },
      true,
      1020,
    );

    expect(tracker.takeReadyRedirect()).toBeUndefined();
  });

  it('从普通文件跳到另一个有 diff 的文件，或离开 diff 超过 1 秒后才打开文件，均不拦截', () => {
    const tracker = new ReviewJumpTracker();
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileA,
        tabKey: plainTabKey(fileA, 1),
        viewColumn: 1,
        line: 5,
        character: 0,
      },
      true,
      1000,
    );
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: plainTabKey(fileB, 1),
        viewColumn: 1,
        line: 40,
        character: 2,
      },
      true,
      1020,
    );
    expect(tracker.takeReadyRedirect()).toBeUndefined();

    // 切到 diff 后再离开到 Webview 停留超过 1 秒
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 5,
        character: 0,
      },
      true,
      2000,
    );
    tracker.recordActiveEditor(undefined, false, 2100);
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileC,
        tabKey: plainTabKey(fileC, 1),
        viewColumn: 1,
        line: 12,
        character: 0,
      },
      true,
      3500,
    );
    expect(tracker.takeReadyRedirect()).toBeUndefined();
  });

  it('目标文件不在 diff 列表时，保持在普通文件界面', () => {
    const tracker = new ReviewJumpTracker();
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 10,
        character: 0,
      },
      true,
      1000,
    );

    const keyB = plainTabKey(fileB, 1);
    tracker.recordTabsChanged({ openedPlainTabKeys: [keyB], closedPlainTabKeys: [], now: 1010 });
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 25,
        character: 3,
      },
      false,
      1015,
    );

    expect(tracker.takeReadyRedirect()).toBeUndefined();
  });

  it('已打开的老 tab 先收到 command selection 再收到 activeEditor，仍能识别跳转并支持连续跨文件跳转', () => {
    const tracker = new ReviewJumpTracker();
    const keyB = plainTabKey(fileB, 1);
    const keyC = plainTabKey(fileC, 1);
    tracker.seedOpenPlainTabs([keyB]);

    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileA,
        tabKey: `diff:${fileA}`,
        viewColumn: 1,
        line: 5,
        character: 0,
      },
      true,
      1000,
    );

    // 即使 onSelectionChanged 比 onActiveEditor 早 5ms 到达
    tracker.recordSelectionChange({
      uri: fileB,
      line: 66,
      character: 8,
      origin: 'command',
      now: 1010,
    });
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileB,
        tabKey: keyB,
        viewColumn: 1,
        line: 66,
        character: 8,
      },
      true,
      1015,
    );
    expect(tracker.takeReadyRedirect()).toEqual({
      uri: fileB,
      tabKey: keyB,
      viewColumn: 1,
      line: 66,
      character: 8,
      closePlainTabIfStillOpen: false,
    });

    // 升级为 fileB diff 后，再继续跳转到 fileC
    tracker.setRedirecting(true);
    tracker.recordActiveEditor(
      {
        kind: 'redline-diff',
        fileUri: fileB,
        tabKey: `diff:${fileB}`,
        viewColumn: 1,
        line: 66,
        character: 8,
      },
      true,
      1030,
    );
    tracker.setRedirecting(false);

    tracker.recordTabsChanged({ openedPlainTabKeys: [keyC], closedPlainTabKeys: [], now: 2000 });
    tracker.recordActiveEditor(
      {
        kind: 'plain-text',
        fileUri: fileC,
        tabKey: keyC,
        viewColumn: 1,
        line: 18,
        character: 2,
      },
      true,
      2005,
    );
    expect(tracker.takeReadyRedirect()).toEqual({
      uri: fileC,
      tabKey: keyC,
      viewColumn: 1,
      line: 18,
      character: 2,
      closePlainTabIfStillOpen: true,
    });
  });
});
