import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  forwardConversationWheel,
  resolveConversationScrollport,
  setConversationInnerScrollport,
} from "../src/client/skeleton/conversation-scrollport.ts";

describe("conversation-scrollport occurrence-scoped registry & wheel forwarding", () => {
  it("moves [data-conversation-scroll] exclusively to the inner scroller and notifies reader intent synchronously before scrollTop changes", () => {
    const dom = new JSDOM(`
      <div data-conversation-content="">
        <div id="host" data-conversation-scroll-host="" data-conversation-scroll="">
          <div id="inner" data-conversation-scroll=""></div>
          <div id="seat" data-composer-seat="">
            <div id="draft"></div>
          </div>
        </div>
        <div id="width-handle"></div>
      </div>
    `);
    const doc = dom.window.document;
    const host = doc.getElementById("host") as HTMLElement;
    const inner = doc.getElementById("inner") as HTMLElement;
    const seat = doc.getElementById("seat") as HTMLElement;
    const draft = doc.getElementById("draft") as HTMLElement;
    const handle = doc.getElementById("width-handle") as HTMLElement;

    let innerTop = 500;
    const events: string[] = [];
    Object.defineProperty(inner, "scrollTop", {
      get: () => innerTop,
      set: (value: number) => {
        events.push(`scrollTop:${value}`);
        innerTop = value;
      },
      configurable: true,
    });

    setConversationInnerScrollport(host, inner, (deltaY) => {
      events.push(`readerIntent:${deltaY}`);
    });

    // Only one [data-conversation-scroll] exists in the occurrence.
    expect(host.hasAttribute("data-conversation-scroll")).toBe(false);
    expect(doc.querySelectorAll("[data-conversation-scroll]")).toHaveLength(1);
    expect(resolveConversationScrollport(seat)).toBe(inner);
    expect(resolveConversationScrollport(draft)).toBe(inner);
    expect(resolveConversationScrollport(handle)).toBe(inner);

    // Upward wheel over composer seat notifies reader intent BEFORE mutating scrollTop.
    const forwarded = forwardConversationWheel(seat, { deltaY: -80, deltaMode: 0 });
    expect(forwarded).toBe(true);
    expect(events).toEqual(["readerIntent:-80", "scrollTop:420"]);

    // Unregistering restores [data-conversation-scroll] on the host.
    setConversationInnerScrollport(host, null);
    expect(host.hasAttribute("data-conversation-scroll")).toBe(true);
    expect(resolveConversationScrollport(seat)).toBe(host);
  });
});
