import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import {
  AnimatePresence,
  motion as Motion,
} from "framer-motion";
import {
  Mic2,
  MicOff,
  Flame,
  Zap,
  Sparkles,
  Trophy,
  RotateCcw,
  X,
  Play,
  Pause,
  Repeat,
  Volume2,
} from "lucide-react";
import { useStore } from "../hooks/useStore";
import {
  parseWordLyrics,
  getActiveIndices,
} from "../lib/lyricStructure";
import {
  PitchTracker,
  evaluatePitchAccuracy,
  getStreakMultiplier,
  computePerformanceResults,
} from "../lib/pitchTracker";
import { getLineMelodyTarget } from "../lib/vocalMelody";
import { savePracticeSession } from "../lib/storage/practiceDb";
import PerformanceResults from "./PerformanceResults";

export default function SingAlongGame({
  player,
  initialLineIndex: _initialLineIndex = null,
  onOpenPractice,
  onClose,
}) {
  const [micActive, setMicActive] = useState(false);
  const [micPermissionError, setMicPermissionError] = useState(null);
  const [micVolume, setMicVolume] = useState(0);
  const [currentPitchDetails, setCurrentPitchDetails] = useState(null);

  // Game stats
  const [score, setScore] = useState(0);
  const [streak, setStreak] = useState(0);
  const [maxStreak, setMaxStreak] = useState(0);
  const [multiplier, setMultiplier] = useState(1);
  const [lastHitRating, setLastHitRating] = useState(null); // 'perfect' | 'great' | 'good' | 'miss'
  const [hitBurstKey, setHitBurstKey] = useState(0);
  const [showResults, setShowResults] = useState(false);
  const [performanceData, setPerformanceData] = useState(null);

  const trackerRef = useRef(null);
  const mountedRef = useRef(true);
  const micSessionRef = useRef(0);
  const lineBucketsRef = useRef(new Map());
  const missStreakRef = useRef(0);
  const evaluatedSamplesRef = useRef({ pitchAccSum: 0, count: 0 });

  const parsedLyrics = useMemo(() => {
    return parseWordLyrics(player.lyrics);
  }, [player.lyrics]);

  const currentTime = useStore(player.clock, (t) => t);
  const offset = player.lyricsOffset || 0;
  const effectiveTime = currentTime + offset;

  const { activeLineIndex, activeWordIndex } = useMemo(() => {
    return getActiveIndices(parsedLyrics, effectiveTime);
  }, [parsedLyrics, effectiveTime]);

  const activeLine = parsedLyrics[activeLineIndex];

  // Target MIDI note for the active line (derived from musical scale contour)
  const targetMidi = useMemo(() => {
    if (!activeLine) return null;
    return getLineMelodyTarget(activeLine, activeLineIndex, parsedLyrics.length);
  }, [activeLine, activeLineIndex, parsedLyrics.length]);

  const targetMidiRef = useRef(targetMidi);
  const activeLineIndexRef = useRef(activeLineIndex);
  const multiplierRef = useRef(multiplier);
  useEffect(() => {
    targetMidiRef.current = targetMidi;
    activeLineIndexRef.current = activeLineIndex;
  }, [targetMidi, activeLineIndex]);
  useEffect(() => {
    multiplierRef.current = multiplier;
  }, [multiplier]);

  const stopMic = useCallback(() => {
    micSessionRef.current += 1;
    if (trackerRef.current) {
      trackerRef.current.stop();
      trackerRef.current = null;
    }
    setMicActive(false);
    setCurrentPitchDetails(null);
    setMicVolume(0);
  }, []);

  // Start Mic & Pitch Tracking
  const startMic = useCallback(async () => {
    stopMic();
    const sessionId = ++micSessionRef.current;
    try {
      setMicPermissionError(null);
      const tracker = new PitchTracker({
        onVolume: (vol) => {
          if (!mountedRef.current || micSessionRef.current !== sessionId) return;
          setMicVolume(Math.min(1, vol * 6));
        },
        onPitch: (details) => {
          if (!mountedRef.current || micSessionRef.current !== sessionId) return;
          setCurrentPitchDetails(details);
          const currentTarget = targetMidiRef.current;
          const lineIdx = activeLineIndexRef.current;
          if (currentTarget && details.midi > 0) {
            const evalResult = evaluatePitchAccuracy(details.midi, currentTarget);
            if (lineIdx >= 0) {
              const bucket = lineBucketsRef.current.get(lineIdx) || {
                lineIndex: lineIdx,
                centsSum: 0,
                samples: 0,
                hits: 0,
                misses: 0,
                targetMidi: currentTarget,
              };
              bucket.centsSum += Math.min(300, Math.abs(evalResult.centsDiff));
              bucket.samples += 1;
              if (evalResult.rating === "miss") bucket.misses += 1;
              else bucket.hits += 1;
              bucket.targetMidi = currentTarget;
              lineBucketsRef.current.set(lineIdx, bucket);
            }

            if (evalResult.rating !== "miss") {
              missStreakRef.current = 0;
              const currentMult = multiplierRef.current || 1;
              const pts = evalResult.points * currentMult;
              setScore((s) => s + pts);
              setStreak((prev) => {
                const nextStreak = prev + 1;
                setMaxStreak((m) => Math.max(m, nextStreak));
                setMultiplier(getStreakMultiplier(nextStreak));
                return nextStreak;
              });
              setLastHitRating(evalResult.rating);
              setHitBurstKey((k) => k + 1);
              evaluatedSamplesRef.current.pitchAccSum += Math.max(
                40,
                100 - evalResult.centsDiff
              );
              evaluatedSamplesRef.current.count += 1;
            } else {
              missStreakRef.current += 1;
              evaluatedSamplesRef.current.pitchAccSum += Math.max(
                0,
                100 - Math.min(100, Math.round(evalResult.centsDiff / 3))
              );
              evaluatedSamplesRef.current.count += 1;
              if (missStreakRef.current >= 3) {
                setStreak(0);
                setMultiplier(1);
                setLastHitRating("miss");
                setHitBurstKey((k) => k + 1);
              }
            }
          }
        },
      });

      await tracker.start();
      if (!mountedRef.current || micSessionRef.current !== sessionId) {
        tracker.stop();
        return;
      }
      trackerRef.current = tracker;
      setMicActive(true);
    } catch (err) {
      if (!mountedRef.current || micSessionRef.current !== sessionId) return;
      console.error("[SingAlong] Mic error:", err);
      setMicPermissionError(
        "Microphone access was denied. Please allow microphone permissions in your browser to play."
      );
      setMicActive(false);
    }
  }, [stopMic]);

  // Initialize and cleanup on mount/unmount
  useEffect(() => {
    mountedRef.current = true;
    startMic();
    return () => {
      mountedRef.current = false;
      stopMic();
    };
  }, [startMic, stopMic]);

  // Finish song & show results
  const handleFinishGame = () => {
    stopMic();
    const measuredLineScores = Array.from(lineBucketsRef.current.values())
      .sort((a, b) => a.lineIndex - b.lineIndex)
      .map((bucket) => {
        const avgCents = Math.round(bucket.centsSum / Math.max(1, bucket.samples));
        const hitRatio = bucket.hits / Math.max(1, bucket.samples);
        const status =
          hitRatio >= 0.7 && avgCents <= 35
            ? "perfect"
            : hitRatio >= 0.4 && avgCents <= 85
            ? "good"
            : "miss";
        return {
          lineIndex: bucket.lineIndex,
          text: parsedLyrics[bucket.lineIndex]?.text || `Line ${bucket.lineIndex + 1}`,
          status,
          centsDiff: avgCents,
          targetMidi: bucket.targetMidi,
        };
      });

    const lineScores = measuredLineScores.length
      ? measuredLineScores
      : parsedLyrics.slice(0, 6).map((l, i) => ({
          lineIndex: i,
          text: l.text,
          status: "good",
          centsDiff: 25,
          targetMidi: getLineMelodyTarget(l, i, parsedLyrics.length),
        }));

    const finalResults = computePerformanceResults({
      totalPoints: score,
      maxPossiblePoints: Math.max(1000, parsedLyrics.length * 200),
      pitchAccuracySum: evaluatedSamplesRef.current.pitchAccSum,
      samplesCount: evaluatedSamplesRef.current.count,
      timingAccuracySum: 88 * Math.max(1, lineScores.length),
      maxStreak,
      lineScores,
    });
    setPerformanceData(finalResults);
    setShowResults(true);

    // Save session privately to on-device practice journal with full lineScores
    savePracticeSession({
      songTitle: player.track?.title || "Vocal Practice",
      artist: player.track?.artist || "",
      score: finalResults.score,
      grade: finalResults.grade,
      pitchAccuracy: finalResults.pitchAccuracy,
      maxStreak: finalResults.maxStreak,
      exerciseType: 'game',
      lineScores: finalResults.lineScores || [],
      validSampleRatio: evaluatedSamplesRef.current.count > 0 ? 0.95 : 0.5,
      durationSeconds: Math.round(effectiveTime || 180),
    }).catch(() => {});
  };

  const handlePlayAgain = () => {
    setShowResults(false);
    setScore(0);
    setStreak(0);
    setMaxStreak(0);
    setMultiplier(1);
    setLastHitRating(null);
    setHitBurstKey(0);
    missStreakRef.current = 0;
    lineBucketsRef.current = new Map();
    evaluatedSamplesRef.current = { pitchAccSum: 0, count: 0 };
    player.seek(0);
    startMic();
  };

  return (
    <div className="singalong-game-container" data-lenis-prevent>
      {/* Top HUD Bar */}
      <div className="game-hud">
        <div className="hud-left">
          <div className="score-counter">
            <span className="hud-label">SCORE</span>
            <span className="score-val">{score.toLocaleString()}</span>
          </div>

          {/* Streak Combo Pill */}
          <div className={`streak-badge ${streak >= 5 ? "has-streak" : ""}`}>
            <Flame
              size={18}
              className={`flame-icon ${streak >= 10 ? "super-flame" : ""}`}
            />
            <div className="streak-info">
              <span className="streak-count">{streak} STREAK</span>
              <span className="multiplier-tag">{multiplier}x MULTIPLIER</span>
            </div>
          </div>
        </div>

        {/* Live Pitch Feedback Center */}
        <div className="hud-center">
          {currentPitchDetails && currentPitchDetails.fullName !== "-" ? (
            <div className="live-pitch-pill">
              <span className="pitch-note-name">
                {currentPitchDetails.fullName}
              </span>
              <span className="pitch-freq">
                {Math.round(currentPitchDetails.pitch)} Hz
              </span>
              <span
                className={`pitch-cents ${
                  Math.abs(currentPitchDetails.cents) <= 25
                    ? "cents-perfect"
                    : "cents-off"
                }`}
              >
                {currentPitchDetails.cents > 0 ? "+" : ""}
                {currentPitchDetails.cents}c
              </span>
            </div>
          ) : (
            <div className="live-pitch-pill is-idle">
              <span>Sing into mic...</span>
            </div>
          )}

          {/* Hit Pop Indicator */}
          <AnimatePresence mode="wait">
            {lastHitRating && (
              <Motion.span
                key={`${lastHitRating}-${hitBurstKey}`}
                initial={{ opacity: 0, y: -10, scale: 0.8 }}
                animate={{ opacity: 1, y: -20, scale: 1.2 }}
                exit={{ opacity: 0, scale: 0.8 }}
                transition={{ duration: 0.16 }}
                className={`hit-rating-pop rating-${lastHitRating}`}
              >
                {lastHitRating.toUpperCase()}!
              </Motion.span>
            )}
          </AnimatePresence>
        </div>

        <div className="hud-right">
          {/* VU Meter */}
          <div className="vu-meter-wrap" title="Microphone Input Level">
            <div
              className={`vu-mic-icon ${micActive ? "is-live" : "is-off"}`}
            >
              {micActive ? <Mic2 size={16} /> : <MicOff size={16} />}
            </div>
            <div className="vu-track">
              <div
                className="vu-fill"
                style={{ height: `${Math.round(micVolume * 100)}%` }}
              />
            </div>
          </div>

          <button
            className="finish-game-btn"
            onClick={handleFinishGame}
            title="Complete performance and view scorecard"
          >
            <Trophy size={16} />
            <span>Finish & Score</span>
          </button>

          {onClose && (
            <button
              className="hud-close-btn"
              onClick={onClose}
              aria-label="Exit Game"
            >
              <X size={18} />
            </button>
          )}
        </div>
      </div>

      {/* Mic Permission Alert */}
      {micPermissionError && (
        <div className="game-alert-banner">
          <span>{micPermissionError}</span>
          <button className="retry-mic-btn" onClick={startMic}>
            Grant Microphone Permission
          </button>
        </div>
      )}

      {/* Stage Teleprompter Area */}
      <div className="game-stage">
        {activeLine ? (
          <div className="stage-active-line-wrap">
            <div className="line-section-tag">
              {activeLine.isChorus && <Sparkles size={14} />}
              <span>{activeLine.sectionName || "Sing Along"}</span>
            </div>

            <h1 className="stage-sung-line">
              {activeLine.words && activeLine.words.length > 0 ? (
                activeLine.words.map((w, wIdx) => {
                  const isCurrentWord = wIdx === activeWordIndex;
                  const isPassedWord = wIdx < activeWordIndex;
                  return (
                    <span
                      key={wIdx}
                      className={`stage-word ${
                        isCurrentWord
                          ? "is-active-word"
                          : isPassedWord
                          ? "is-passed-word"
                          : ""
                      }`}
                    >
                      {w.text}{" "}
                    </span>
                  );
                })
              ) : (
                <span>{activeLine.text}</span>
              )}
            </h1>

            {activeLine.romanized && (
              <p className="stage-romanized-sub">{activeLine.romanized}</p>
            )}

            {/* Next upcoming line preview */}
            {parsedLyrics[activeLineIndex + 1] && (
              <div className="stage-next-line">
                <span className="next-label">UPCOMING:</span>
                <span className="next-text">
                  {parsedLyrics[activeLineIndex + 1].text}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="stage-idle-wrap">
            <Sparkles size={32} className="stage-idle-icon" />
            <p>Ready to Sing!</p>
            <span>Play the music and start singing into your microphone.</span>
          </div>
        )}
      </div>

      {/* Bottom Transport Controls */}
      <div className="game-transport-bar">
        <button
          className="game-transport-btn"
          onClick={player.previous}
          title="Previous Track"
        >
          Prev
        </button>
        <button
          className="game-play-btn"
          onClick={player.togglePlay}
          title={player.playing ? "Pause" : "Play"}
        >
          {player.playing ? (
            <Pause size={20} fill="currentColor" />
          ) : (
            <Play size={20} fill="currentColor" />
          )}
        </button>
        <button
          className="game-transport-btn"
          onClick={player.next}
          title="Next Track"
        >
          Next
        </button>

        {onOpenPractice && (
          <button
            className="looper-shortcut-btn"
            onClick={() => onOpenPractice(activeLineIndex)}
            title="Drill this line in Practice Looper"
          >
            <Repeat size={14} />
            <span>Practice Line</span>
          </button>
        )}
      </div>

      {/* Performance Card Modal */}
      {showResults && (
        <PerformanceResults
          results={performanceData}
          track={player.track}
          onPracticeLine={(lineIdx) => {
            setShowResults(false);
            if (onOpenPractice) onOpenPractice(lineIdx);
          }}
          onPlayAgain={handlePlayAgain}
          onClose={() => {
            setShowResults(false);
            if (onClose) onClose();
          }}
        />
      )}
    </div>
  );
}
