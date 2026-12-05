/**
 * @canvas      17 Illustrations
 * @ds          maude-v2
 * @platform    desktop
 * @kind        canvas
 * @stack       React 19 · TSX · Bun.build
 * @history     .design/_history/ui-17_illustrations
 *
 * A blank canvas (V2 S6.1): an empty DesignCanvas, no artboards, no content. ⌘N makes this, and
 * so does Home's "Start with an empty canvas". The first thing on it is whatever the person
 * (or AI) adds — an artboard (F), a sticky, or a sentence in the AI chat panel.
 *
 * To add an artboard, put a <DCSection> inside <DesignCanvas> and a <DCArtboard> in that. Give
 * each artboard a stable id, a label, and a width/height — and a `kind` when it is not a digital
 * screen. Capture-safe by construction: it imports the canvas library and nothing else.
 */

import { DesignCanvas, DCSection, DCArtboard } from "@maude/canvas-lib";
import "./17 Illustrations.css";
import { PencilDefs } from "../system/maude-v2/preview/_pencil";
import { CraftBoard, LayersBoard, NowApp, NowMap, PlayBoard, ScoreBoard, SetBoard, UseBoard } from "./_illo-board";

export default function Board17Illustrations() {
  return (
    <DesignCanvas>
      <DCSection id="now" title="How it is today" subtitle="The app, the site and the design system each show something different">
        <DCArtboard id="now-app" label="1 · In the app — eight spots, built from rectangles and circles" kind="digital" fixed width={1440} height={900}>
          <PencilDefs />
          <NowApp />
        </DCArtboard>
        <DCArtboard id="now-map" label="2 · The map — what lives where" kind="digital" fixed width={1440} height={900}>
          <NowMap />
        </DCArtboard>
      </DCSection>

      <DCSection id="proposal" title="Proposal — drawn by hand" subtitle="The same eight moments, redrawn with a pencil: pressure, a second pass, hatching, colour a little out of register">
        <DCArtboard id="il-set" label="3 · The set — eight scenes, 480 × 320" kind="digital" fixed width={2080} height={1040}>
          <SetBoard />
        </DCArtboard>
        <DCArtboard id="il-craft" label="4 · The craft — ruled on the left, drawn on the right" kind="digital" fixed width={1440} height={1320}>
          <CraftBoard />
        </DCArtboard>
        <DCArtboard id="il-use" label="5 · In use — app, site, a post, dark" kind="digital" fixed width={1440} height={1180}>
          <UseBoard />
        </DCArtboard>
      </DCSection>

      <DCSection id="spike" title="Spike — take it apart, build it in order" subtitle="A scene is a list of marks in the order a person would draw them. The order is the animation.">
        <DCArtboard id="sp-layers" label="6 · Taken apart — six stages of one scene" kind="digital" fixed width={2080} height={580}>
          <LayersBoard />
        </DCArtboard>
        <DCArtboard id="sp-play" label="7 · Built in order — live (Replay; hover the objects)" kind="digital" fixed width={2080} height={820}>
          <PlayBoard />
        </DCArtboard>
        <DCArtboard id="sp-score" label="8 · The score — where the feeling comes from" kind="digital" fixed width={2080} height={680}>
          <ScoreBoard />
        </DCArtboard>
      </DCSection>
    </DesignCanvas>
  );
}
