import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  AnimatePresence,
  motion as Motion,
} from "framer-motion";
import {
  Repeat,
  Play,
  Pause,
  Zap,
  Gauge,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
  Sparkles,
  Mic2,
  X,
  RotateCcw,
  Plus,
  Minus,
} from "lucide-react";
import { useStore } from "../hooks/useStore";
import { useVocalRecording } from "../hooks/useVocalRecording";
import VocalTakeReview from "./VocalTakeReview";
import { savePracticeSession } from "../lib/storage/practiceDb";
import {
  parseWordLyrics,
  extractSectionChips,
} from "../lib/lyricStructure";

export default function PracticeMode({
  player,
  initialLineIndex = null,
  onOpenSingAlong,
  onClose,
}) {
  const [selectedLineIndex, setSelectedLineIndex] = useState(
    initialLineIndex !== null ? initialLineIndex : 0
  );
  const [selectedSectionId, setSelectedSectionId] = useState(null);
  const [loopType, setLoopType] = useState("line"); // 'line' | 'section' | 'custom'
  const [speed, setSpeed] = useState(() => player.speed || 1.0);
  const [loopActive, setLoopActive] = useState(true);
  const [micError, setMicError] = useState("");

  const recorder = useVocalRecording();

  const parsedLyrics = useMemo(() => {
    return parseWordLyrics(player.lyrics);
  }, [player.lyrics]);

  // A-B loop boundaries in seconds
  const [loopA, setLoopA] = useState(() => {
    const first = parseWordLyrics(player.lyrics)?.[initialLineIndex ?? 0];
    return first ? parseFloat(Math.max(0, first.time - 0.2).toFixed(2)) : 0;
  });
  const [loopB, setLoopB] = useState(() => {
    const first = parseWordLyrics(player.lyrics)?.[initialLineIndex ?? 0];
    return first ? parseFloat((first.endTime + 0.3).toFixed(2)) : 5;
  });

  const sections = useMemo(() => {
    return extractSectionChips(parsedLyrics);
  }, [parsedLyrics]);

  const currentTime = useStore(player.clock, (t) => t);
  const offset = player.lyricsOffset || 0;
  const effectiveTime = currentTime + offset;
  const currentLine = parsedLyrics[selectedLineIndex];

  const seekToLyricTime = useCallback(
    (lyricTime) => {
      player.seek(Math.max(0, lyricTime - offset));
    },
    [player, offset]
  );

  const handleToggleRecord = async () => {
    setMicError("");
    if (recorder.isRecording) {
      const take = await recorder.stopRecording();
      if (take && currentLine) {
        savePracticeSession({
          songTitle: player.track?.title || "Loop Practice",
          artist: player.track?.artist || "",
          score: 75,
          grade: "B",
          pitchAccuracy: 75,
          exerciseType: 'looper',
          lineScores: [{ lineIndex: selectedLineIndex, text: currentLine.text, status: 'good', centsDiff: 40 }],
          durationSeconds: take.duration || 10,
          validSampleRatio: 0.95,
        }).catch(() => {});
      }
    } else {
      try {
        await recorder.startRecording();
        seekToLyricTime(loopA);
        if (!player.playing) player.togglePlay();
      } catch (err) {
        setMicError(err.message || "Microphone access is required to record your vocal take.");
      }
    }
  };

  // Reset loop bounds when track or lyrics change
  const prevTrackKeyRef = useRef(`${player.track?.id || ""}:${parsedLyrics.length}`);
  useEffect(() => {
    const nextKey = `${player.track?.id || ""}:${parsedLyrics.length}`;
    if (nextKey === prevTrackKeyRef.current) return;
    prevTrackKeyRef.current = nextKey;
    const idx =
      initialLineIndex !== null && initialLineIndex < parsedLyrics.length
        ? initialLineIndex
        : 0;
    const target = parsedLyrics[idx];
    setSelectedLineIndex(idx);
    setSelectedSectionId(null);
    setLoopType("line");
    if (target) {
      setLoopA(parseFloat(Math.max(0, target.time - 0.2).toFixed(2)));
      setLoopB(parseFloat((target.endTime + 0.3).toFixed(2)));
    } else {
      setLoopA(0);
      setLoopB(5);
    }
  }, [player.track?.id, parsedLyrics, initialLineIndex]);

  const handleSelectLine = useCallback((index) => {
    setLoopType("line");
    setSelectedSectionId(null);
    setSelectedLineIndex(index);
    const line = parsedLyrics[index];
    if (line) {
      const start = Math.max(0, line.time - 0.2);
      const end = line.endTime + 0.3;
      setLoopA(parseFloat(start.toFixed(2)));
      setLoopB(parseFloat(end.toFixed(2)));
      seekToLyricTime(start);
    }
  }, [parsedLyrics, seekToLyricTime]);

  // Synchronize when initialLineIndex prop changes from outside
  const prevInitialIndexRef = useRef(initialLineIndex);
  useEffect(() => {
    if (initialLineIndex !== null && initialLineIndex !== prevInitialIndexRef.current) {
      prevInitialIndexRef.current = initialLineIndex;
      handleSelectLine(initialLineIndex);
    }
  }, [initialLineIndex, handleSelectLine]);

  // Handle looping logic: when effectiveTime exceeds loopB, jump back to loopA
  useEffect(() => {
    if (!loopActive) return;
    if (loopB > loopA && effectiveTime >= loopB) {
      seekToLyricTime(loopA);
    }
  }, [effectiveTime, loopActive, loopA, loopB, seekToLyricTime]);

  // Adjust playback speed
  const handleSetSpeed = (newSpeed) => {
    setSpeed(newSpeed);
    if (player.setSpeed) {
      player.setSpeed(newSpeed);
    }
  };

  const handleSelectSection = (sec) => {
    setLoopType("section");
    setSelectedSectionId(sec.id);
    const start = Math.max(0, sec.time - 0.2);
    setLoopA(parseFloat(start.toFixed(2)));
    setLoopB(parseFloat((sec.endTime + 0.3).toFixed(2)));
    if (sec.lineIndices.length > 0) {
      setSelectedLineIndex(sec.lineIndices[0]);
    }
    seekToLyricTime(start);
  };

  // Fine tune loop bounds
  const adjustLoopA = (delta) => {
    setLoopType("custom");
    setLoopA((prev) =>
      Math.max(0, Math.min(loopB - 0.5, parseFloat((prev + delta).toFixed(2))))
    );
  };

  const adjustLoopB = (delta) => {
    setLoopType("custom");
    setLoopB((prev) => Math.max(loopA + 0.5, parseFloat((prev + delta).toFixed(2))));
  };

  const loopDuration = Math.max(0.1, loopB - loopA);
  const loopProgress = Math.min(
    1,
    Math.max(0, (effectiveTime - loopA) / loopDuration)
  );

  return (
    <div className="practice-mode-container" data-lenis-prevent>
      {/* Top Header */}
      <div className="practice-header">
        <div className="practice-header-left">
          <Repeat size={20} className="header-icon-spin" />
          <div>
            <h2 className="practice-title">Vocal Practice & Line Looper</h2>
            <span className="practice-subtitle">
              Loop challenging vocal runs, master syllable timing, and drill
              chorus hooks at custom speeds.
            </span>
          </div>
        </div>

        <div className="practice-header-actions">
          {onOpenSingAlong && (
            <button
              className="action-pill-btn vocal-test-pill"
              onClick={() => onOpenSingAlong(selectedLineIndex)}
              title="Test this section in Vocal Pitch Game"
            >
              <Mic2 size={16} />
              <span>Test with Vocal Game</span>
            </button>
          )}

          {onClose && (
            <button
              className="practice-close-btn"
              onClick={onClose}
              aria-label="Close Practice Mode"
            >
              <X size={20} />
            </button>
          )}
        </div>
      </div>

      {/* Main Studio Deck */}
      <div className="practice-deck">
        {/* Active Line Hero Display */}
        <div className="practice-focus-card">
          <div className="focus-card-header">
            <span className="card-badge">
              {loopType === "line"
                ? `Line ${selectedLineIndex + 1} of ${parsedLyrics.length}`
                : "Section Loop"}
            </span>

            {currentLine?.isFast && (
              <span className="fast-drill-badge">
                <Zap size={13} /> {currentLine.syllablesPerSec} syl/sec (Fast Drill)
              </span>
            )}

            {currentLine?.isChorus && (
              <span className="chorus-badge">
                <Sparkles size={12} /> Hook / Chorus
              </span>
            )}
          </div>

          <div className="focus-card-lyrics">
            <p className="focus-native-text">
              {currentLine?.text || "Select a line below to begin practice"}
            </p>
            {currentLine?.romanized && (
              <p className="focus-romanized-text">{currentLine.romanized}</p>
            )}
          </div>

          {/* Loop Progress Visualizer Bar */}
          <div className="loop-progress-wrapper">
            <div
              className="loop-progress-fill"
              style={{ width: `${(loopProgress * 100).toFixed(1)}%` }}
            />
            <div className="loop-time-markers">
              <span>A: {loopA.toFixed(1)}s</span>
              <span className="current-pos">
                {effectiveTime.toFixed(1)}s ({((loopProgress) * 100).toFixed(0)}%)
              </span>
              <span>B: {loopB.toFixed(1)}s</span>
            </div>
          </div>

          {/* Looper Transport Controls */}
          <div className="practice-transport">
            <div className="transport-row">
              <button
                className={`loop-toggle-btn ${loopActive ? "is-active" : ""}`}
                onClick={() => setLoopActive(!loopActive)}
                title="Toggle Loop Auto-Repeat"
              >
                <Repeat size={16} />
                <span>{loopActive ? "Looping Active" : "Loop Paused"}</span>
              </button>

              <button
                className="transport-main-btn"
                onClick={player.togglePlay}
                title={player.playing ? "Pause" : "Play"}
              >
                {player.playing ? (
                  <Pause size={22} fill="currentColor" />
                ) : (
                  <Play size={22} fill="currentColor" />
                )}
              </button>

              <button
                className={`record-take-btn ${recorder.isRecording ? "is-recording" : ""}`}
                onClick={handleToggleRecord}
                title={recorder.isRecording ? "Stop Recording Vocal Take" : "Record Your Voice"}
              >
                <Mic2 size={16} />
                <span>{recorder.isRecording ? `Recording (${recorder.recordingDuration}s)` : "Record Take"}</span>
              </button>

              <button
                className="restart-loop-btn"
                onClick={() => seekToLyricTime(loopA)}
                title="Restart Loop from Marker A"
              >
                <RotateCcw size={16} />
                <span>Restart Loop</span>
              </button>
            </div>

            {micError && (
              <div className="game-alert-banner">
                <span>{micError}</span>
              </div>
            )}

            {/* Vocal Take Playback Review */}
            {recorder.recordedUrl && (
              <VocalTakeReview
                recordedBlob={recorder.recordedBlob}
                recordedUrl={recorder.recordedUrl}
                recordingDuration={recorder.recordingDuration}
                isPlayingTake={recorder.isPlayingTake}
                takeProgress={recorder.takeProgress}
                onPlay={recorder.playTake}
                onPause={recorder.pauseTake}
                onClear={recorder.clearRecording}
                songTitle={player.track?.title || "Loop Practice"}
              />
            )}

            {/* A/B Boundary Fine-Tuning */}
            <div className="boundary-controls">
              <div className="boundary-group">
                <span className="boundary-label">Start Point (A):</span>
                <button
                  className="fine-btn"
                  onClick={() => adjustLoopA(-0.2)}
                  title="-0.2s"
                  aria-label="Decrease start point by 0.2 seconds"
                >
                  <Minus size={12} />
                </button>
                <span className="boundary-val">{loopA.toFixed(2)}s</span>
                <button
                  className="fine-btn"
                  onClick={() => adjustLoopA(0.2)}
                  title="+0.2s"
                  aria-label="Increase start point by 0.2 seconds"
                >
                  <Plus size={12} />
                </button>
              </div>

              <div className="boundary-group">
                <span className="boundary-label">End Point (B):</span>
                <button
                  className="fine-btn"
                  onClick={() => adjustLoopB(-0.2)}
                  title="-0.2s"
                  aria-label="Decrease end point by 0.2 seconds"
                >
                  <Minus size={12} />
                </button>
                <span className="boundary-val">{loopB.toFixed(2)}s</span>
                <button
                  className="fine-btn"
                  onClick={() => adjustLoopB(0.2)}
                  title="+0.2s"
                  aria-label="Increase end point by 0.2 seconds"
                >
                  <Plus size={12} />
                </button>
              </div>
            </div>

            {/* Speed Control Strip */}
            <div className="practice-speed-strip">
              <span className="speed-label">
                <Gauge size={14} /> Tempo:
              </span>
              {[0.5, 0.75, 1.0, 1.25, 1.5].map((s) => (
                <button
                  key={s}
                  className={`speed-chip ${speed === s ? "is-selected" : ""}`}
                  onClick={() => handleSetSpeed(s)}
                  title={`Play at ${s}x speed (pitch preserved)`}
                >
                  {s}x
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Section Looper Selector */}
        {sections.length > 0 && (
          <div className="practice-sections-panel">
            <span className="panel-title">Loop Whole Section:</span>
            <div className="sections-grid">
              {sections.map((sec) => (
                <button
                  key={sec.id}
                  className={`section-loop-card ${sec.type} ${
                    loopType === "section" && selectedSectionId === sec.id
                      ? "is-active"
                      : ""
                  }`}
                  onClick={() => handleSelectSection(sec)}
                >
                  <div className="card-top">
                    {sec.type === "chorus" ? (
                      <Sparkles size={14} />
                    ) : (
                      <Repeat size={14} />
                    )}
                    <span className="sec-title">{sec.label}</span>
                  </div>
                  <span className="sec-duration">
                    {(sec.endTime - sec.time).toFixed(1)}s loop
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Line Selector List */}
        <div className="practice-lines-panel">
          <span className="panel-title">Choose Line to Drill:</span>
          <div className="practice-lines-list">
            {parsedLyrics.map((line, idx) => {
              const isSelected = idx === selectedLineIndex && loopType === "line";
              return (
                <div
                  key={line.id || idx}
                  className={`practice-line-row ${
                    isSelected ? "is-selected-line" : ""
                  }`}
                  onClick={() => handleSelectLine(idx)}
                >
                  <span className="row-number">{idx + 1}</span>
                  <div className="row-text">
                    <span className="line-main">{line.text}</span>
                    {line.romanized && (
                      <span className="line-sub">{line.romanized}</span>
                    )}
                  </div>

                  <div className="row-badges">
                    {line.isFast && (
                      <span className="fast-chip">
                        <Zap size={11} /> Fast
                      </span>
                    )}
                    {line.isChorus && (
                      <span className="chorus-chip">
                        <Sparkles size={11} /> Hook
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
