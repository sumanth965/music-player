import { useState, useRef, useEffect, useCallback } from 'react';
import { getSupportedAudioMimeType } from '../lib/vocalRecorder';

export function useVocalRecording() {
  const [isRecording, setIsRecording] = useState(false);
  const [recordingDuration, setRecordingDuration] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState(null);
  const [recordedUrl, setRecordedUrl] = useState(null);
  const [isPlayingTake, setIsPlayingTake] = useState(false);
  const [takeProgress, setTakeProgress] = useState(0);

  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const timerIntervalRef = useRef(null);
  const startTimeRef = useRef(0);
  const audioPlayerRef = useRef(null);
  const streamRef = useRef(null);
  const ownsStreamRef = useRef(false);
  const recordedUrlRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clear previous recording URL when replaced or unmounted
  const clearRecording = useCallback(() => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current = null;
    }
    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }
    setRecordedBlob(null);
    setRecordedUrl(null);
    setRecordingDuration(0);
    setIsPlayingTake(false);
    setTakeProgress(0);
  }, []);

  // Start recording
  const startRecording = useCallback(async (externalStream = null) => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.ondataavailable = null;
      mediaRecorderRef.current.onstop = null;
      try {
        mediaRecorderRef.current.stop();
      } catch {
        /* ignore */
      }
      mediaRecorderRef.current = null;
    }
    if (ownsStreamRef.current && streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }

    clearRecording();
    audioChunksRef.current = [];

    let stream = externalStream;
    let owns = false;
    if (!stream) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: false, // Better vocal dynamics for singing
            autoGainControl: false,
          },
        });
        owns = true;
      } catch (err) {
        throw new Error(`Microphone access failed: ${err.message}`);
      }
    }

    if (!mountedRef.current) {
      if (owns) stream.getTracks().forEach((track) => track.stop());
      return;
    }

    streamRef.current = owns ? stream : null;
    ownsStreamRef.current = owns;

    let recorder;
    try {
      const mimeType = getSupportedAudioMimeType() || undefined;
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch (err) {
      if (owns) {
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        ownsStreamRef.current = false;
      }
      throw err;
    }
    mediaRecorderRef.current = recorder;

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        audioChunksRef.current.push(e.data);
      }
    };

    recorder.start(250); // Slice chunks every 250ms
    setIsRecording(true);
    setRecordingDuration(0);

    const startTime = Date.now();
    startTimeRef.current = startTime;
    timerIntervalRef.current = setInterval(() => {
      setRecordingDuration(Math.floor((Date.now() - startTime) / 1000));
    }, 500);
  }, [clearRecording]);

  // Stop recording
  const stopRecording = useCallback(() => {
    return new Promise((resolve) => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }

      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state === 'inactive') {
        setIsRecording(false);
        resolve(null);
        return;
      }

      recorder.onstop = () => {
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, { type: mimeType });
        audioChunksRef.current = [];
        const elapsed = startTimeRef.current
          ? Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000))
          : 0;
        mediaRecorderRef.current = null;

        if (ownsStreamRef.current && streamRef.current) {
          streamRef.current.getTracks().forEach((track) => track.stop());
          streamRef.current = null;
          ownsStreamRef.current = false;
        }

        if (!mountedRef.current) {
          resolve(null);
          return;
        }

        const url = URL.createObjectURL(blob);
        if (recordedUrlRef.current) {
          URL.revokeObjectURL(recordedUrlRef.current);
        }
        recordedUrlRef.current = url;

        setRecordedBlob(blob);
        setRecordedUrl(url);
        setRecordingDuration(elapsed);
        setIsRecording(false);

        resolve({ blob, url, duration: elapsed });
      };

      recorder.stop();
    });
  }, []);

  // Playback recorded take
  const playTake = useCallback(() => {
    if (!recordedUrl) return;

    if (!audioPlayerRef.current) {
      const audio = new Audio(recordedUrl);
      audioPlayerRef.current = audio;

      audio.ontimeupdate = () => {
        if (audio.duration > 0) {
          setTakeProgress(audio.currentTime / audio.duration);
        }
      };

      audio.onended = () => {
        setIsPlayingTake(false);
        setTakeProgress(0);
      };
    }

    audioPlayerRef.current.play().then(() => {
      setIsPlayingTake(true);
    }).catch(() => {
      setIsPlayingTake(false);
    });
  }, [recordedUrl]);

  const pauseTake = useCallback(() => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      setIsPlayingTake(false);
    }
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);
      if (mediaRecorderRef.current) {
        mediaRecorderRef.current.ondataavailable = null;
        mediaRecorderRef.current.onstop = null;
        if (mediaRecorderRef.current.state !== 'inactive') {
          try {
            mediaRecorderRef.current.stop();
          } catch {
            /* ignore */
          }
        }
        mediaRecorderRef.current = null;
      }
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
        audioPlayerRef.current = null;
      }
      if (recordedUrlRef.current) {
        URL.revokeObjectURL(recordedUrlRef.current);
        recordedUrlRef.current = null;
      }
      if (ownsStreamRef.current && streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
    };
  }, []);

  return {
    isRecording,
    recordingDuration,
    recordedBlob,
    recordedUrl,
    startRecording,
    stopRecording,
    clearRecording,
    playTake,
    pauseTake,
    isPlayingTake,
    takeProgress,
  };
}

