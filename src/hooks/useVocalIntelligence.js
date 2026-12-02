import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  getPracticeHistory,
  deletePracticeSession,
  clearPracticeHistory,
  getStoredVocalRange,
  getDailyPlan,
  saveDailyPlan,
} from '../lib/storage/practiceDb';
import { identifyWeakSections } from '../lib/vocalIntelligence/weaknessAnalyzer';
import { generateRecommendations } from '../lib/vocalIntelligence/recommendationEngine';
import { calculateAdaptiveDifficulty } from '../lib/vocalIntelligence/difficultyEngine';
import { analyzeVocalProgress } from '../lib/vocalIntelligence/progressAnalyzer';
import {
  generateDailyPlan,
  togglePlanTask,
  getTodayDateString,
} from '../lib/vocalIntelligence/practicePlanGenerator';
import { generateCoachInsights } from '../lib/vocalIntelligence/vocalInsights';

const DIFFICULTY_STORAGE_KEY = 'swar_difficulty_tier';

export function useVocalIntelligence() {
  const [sessions, setSessions] = useState([]);
  const [vocalRange, setVocalRange] = useState(null);
  const [dailyPlan, setDailyPlan] = useState(null);
  const [manualDifficulty, setManualDifficultyState] = useState(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(DIFFICULTY_STORAGE_KEY) : null;
      return saved || null;
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(true);

  const setManualDifficulty = useCallback((tier) => {
    setManualDifficultyState(tier);
    try {
      if (typeof localStorage !== 'undefined') {
        if (tier) localStorage.setItem(DIFFICULTY_STORAGE_KEY, tier);
        else localStorage.removeItem(DIFFICULTY_STORAGE_KEY);
      }
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const loadIntelligence = useCallback(async () => {
    const history = await getPracticeHistory();
    const range = getStoredVocalRange();
    const today = getTodayDateString();
    let plan = await getDailyPlan(today);
    if (!plan) {
      plan = generateDailyPlan(history, range, today);
      await saveDailyPlan(plan);
    }
    return { history: history || [], range, plan };
  }, []);

  // Load primary data
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const data = await loadIntelligence();
      setSessions(data.history);
      setVocalRange(data.range);
      setDailyPlan(data.plan);
    } catch (err) {
      console.warn('[useVocalIntelligence] Failed to refresh intelligence:', err);
    } finally {
      setLoading(false);
    }
  }, [loadIntelligence]);

  useEffect(() => {
    let active = true;
    loadIntelligence()
      .then((data) => {
        if (!active) return;
        setSessions(data.history);
        setVocalRange(data.range);
        setDailyPlan(data.plan);
      })
      .catch((err) => {
        if (active) console.warn('[useVocalIntelligence] Failed to load intelligence:', err);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadIntelligence]);

  // Derived Intelligence Computations (memoized to prevent re-render thrashing)
  const weakSections = useMemo(() => {
    return identifyWeakSections(sessions, { minAttempts: 2 });
  }, [sessions]);

  const recommendations = useMemo(() => {
    return generateRecommendations(sessions, vocalRange);
  }, [sessions, vocalRange]);

  const difficulty = useMemo(() => {
    return calculateAdaptiveDifficulty(sessions, manualDifficulty);
  }, [sessions, manualDifficulty]);

  const progress = useMemo(() => {
    return analyzeVocalProgress(sessions, vocalRange);
  }, [sessions, vocalRange]);

  const insights = useMemo(() => {
    return generateCoachInsights(sessions, vocalRange);
  }, [sessions, vocalRange]);

  // Actions
  const toggleTask = useCallback(async (taskId) => {
    let updatedPlan = null;
    setDailyPlan((prev) => {
      if (!prev) return prev;
      updatedPlan = togglePlanTask(prev, taskId);
      return updatedPlan;
    });
    if (updatedPlan) {
      await saveDailyPlan(updatedPlan);
    }
  }, []);

  const removeSession = useCallback(async (id) => {
    await deletePracticeSession(id);
    await refresh();
  }, [refresh]);

  const clearHistory = useCallback(async () => {
    await clearPracticeHistory();
    await refresh();
  }, [refresh]);

  return {
    loading,
    sessions,
    vocalRange,
    dailyPlan,
    weakSections,
    recommendations,
    difficulty,
    progress,
    insights,
    refresh,
    toggleTask,
    setManualDifficulty,
    removeSession,
    clearHistory,
  };
}

