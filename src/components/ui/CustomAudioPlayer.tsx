import React, { useRef, useState, useEffect } from 'react';
import { Play, Pause, Volume2, VolumeX, Mic } from 'lucide-react';
import { useTranslation } from '../../lib/translations';

class AudioPlaybackManager {
    private currentAudio: HTMLAudioElement | null = null;

    public play(audio: HTMLAudioElement) {
        if (this.currentAudio && this.currentAudio !== audio) {
            try {
                this.currentAudio.pause();
            } catch {}
        }
        this.currentAudio = audio;
    }

    public pause(audio: HTMLAudioElement) {
        if (this.currentAudio === audio) {
            this.currentAudio = null;
        }
    }
}

const audioPlaybackManager = new AudioPlaybackManager();

interface CustomAudioPlayerProps {
    src: string;
    name?: string;
}

export const CustomAudioPlayer: React.FC<CustomAudioPlayerProps> = ({ src, name = 'Audio Message' }) => {
    const { t } = useTranslation();
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [isMuted, setIsMuted] = useState(false);

    const togglePlay = () => {
        if (!audioRef.current) return;
        if (isPlaying) {
            audioRef.current.pause();
        } else {
            audioPlaybackManager.play(audioRef.current);
            audioRef.current.play().catch(() => {});
        }
    };

    const toggleMute = () => {
        if (!audioRef.current) return;
        audioRef.current.muted = !isMuted;
        setIsMuted(!isMuted);
    };

    const handleTimeUpdate = () => {
        if (!audioRef.current) return;
        setCurrentTime(audioRef.current.currentTime);
    };

    const handleLoadedMetadata = () => {
        if (!audioRef.current) return;
        setDuration(audioRef.current.duration);
    };

    const handleAudioEnded = () => {
        setIsPlaying(false);
        setCurrentTime(0);
    };

    const handleSeekChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        if (!audioRef.current) return;
        const seekValue = Number(e.target.value);
        audioRef.current.currentTime = seekValue;
        setCurrentTime(seekValue);
    };

    const formatTime = (time: number) => {
        if (isNaN(time)) return '0:00';
        const mins = Math.floor(time / 60);
        const secs = Math.floor(time % 60);
        return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    };

    // Keep play state synchronized in case audio is paused externally
    useEffect(() => {
        const audio = audioRef.current;
        if (!audio) return;

        const onPlay = () => {
            audioPlaybackManager.play(audio);
            setIsPlaying(true);
        };
        const onPause = () => {
            audioPlaybackManager.pause(audio);
            setIsPlaying(false);
        };

        audio.addEventListener('play', onPlay);
        audio.addEventListener('pause', onPause);

        return () => {
            audio.removeEventListener('play', onPlay);
            audio.removeEventListener('pause', onPause);
            audioPlaybackManager.pause(audio);
        };
    }, []);

    const progressPercent = duration > 0 ? (currentTime / duration) * 100 : 0;

    return (
        <div className="w-full p-4 rounded-2xl bg-[var(--color-bg-secondary)] border border-[var(--color-border-subtle)] flex flex-col gap-3 shadow-sm hover:shadow-md transition-all duration-300">
            <audio
                ref={audioRef}
                src={src}
                onTimeUpdate={handleTimeUpdate}
                onLoadedMetadata={handleLoadedMetadata}
                onEnded={handleAudioEnded}
                preload="metadata"
            />

            <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-full bg-[var(--color-accent)]/10 text-[var(--color-accent)] flex items-center justify-center shrink-0">
                        <Mic size={14} className="animate-pulse" />
                    </div>
                    <div className="flex flex-col min-w-0">
                        <span className="text-xs font-semibold text-[var(--color-text-primary)] truncate max-w-[180px] md:max-w-[240px]">{name}</span>
                        <span className="text-[8px] text-[var(--color-text-tertiary)] font-bold">{t('audio.auralResponse')}</span>
                    </div>
                </div>
                
                <button
                    onClick={toggleMute}
                    className="p-1.5 rounded-lg hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] transition-colors active:scale-90"
                    title={isMuted ? t('audio.unmute') : t('audio.mute')}
                >
                    {isMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                </button>
            </div>

            <div className="flex items-center gap-3">
                <button
                    onClick={togglePlay}
                    className="w-10 h-10 rounded-full bg-[var(--color-brand-primary)] hover:bg-[var(--color-brand-hover)] text-[var(--color-bg-primary)] flex items-center justify-center shrink-0 shadow-md hover:shadow-lg transition-all duration-300 active:scale-95 group"
                >
                    {isPlaying ? (
                        <Pause size={16} className="fill-current group-hover:scale-95 transition-transform" />
                    ) : (
                        <Play size={16} className="fill-current translate-x-0.5 group-hover:scale-105 transition-transform" />
                    )}
                </button>

                <div className="flex-1 flex flex-col gap-1">
                    <input
                        type="range"
                        min="0"
                        max={duration || 100}
                        step="0.05"
                        value={currentTime}
                        onChange={handleSeekChange}
                        className="w-full accent-[var(--color-brand-primary)] h-1.5 bg-[var(--color-border-strong)] dark:bg-white/10 rounded-lg appearance-none cursor-pointer"
                        style={{
                            background: `linear-gradient(to right, var(--color-brand-primary)) 0%, var(--color-brand-primary) ${progressPercent}%, var(--color-border-strong) ${progressPercent}%, var(--color-border-strong) 100%`
                        }}
                    />
                    <div className="flex justify-between text-[10px] text-[var(--color-text-tertiary)] font-bold">
                        <span>{formatTime(currentTime)}</span>
                        <span>{formatTime(duration)}</span>
                    </div>
                </div>
            </div>
        </div>
    );
};
