import React, { useCallback, useEffect, useState } from 'react';
import type { UserProfile } from '../../../types';
import {
    SavedStamp,
    SettingsPanel,
    SettingsRow,
    SettingsSection,
    SettingsSelect,
    SettingsViewTitle,
    Switch,
    useSavedStamp,
} from './SettingsShared';
import { cn } from '../../../lib/utils';
import { dbService } from '../../../services/supabaseService';
import { LOCAL_ONLY_UID, updateLocalProfile } from '../../../hooks/useAppAuth';
import { useTranslation } from '../../../lib/translations';
import { LANGUAGE_NAMES, type Language } from '../../../store/useLanguageStore';
import { useToast } from '../../ui/Toast';
import {
    STYLE_PRESETS,
    STYLE_SLIDERS,
    type SliderLevel,
    type StylePresetId,
} from '../../../config/personalStyle';
import { usePersonalizationStore } from '../../../store/usePersonalizationStore';
import { ContextSettings } from '../ContextSettings';

const SLIDER_LEVEL_OPTIONS: ReadonlyArray<{ value: SliderLevel; label: string }> = [
    { value: 'default', label: 'Default' },
    { value: 'more', label: 'More' },
    { value: 'less', label: 'Less' },
];

const STYLE_PRESET_OPTIONS = STYLE_PRESETS.map((p) => ({ value: p.id, label: p.label }));

const LANGUAGE_OPTIONS = (Object.keys(LANGUAGE_NAMES) as Language[]).map((lang) => ({
    value: lang,
    label: LANGUAGE_NAMES[lang],
}));

const StyleSection: React.FC = () => {
    const style = usePersonalizationStore();
    const preset = STYLE_PRESETS.find((p) => p.id === style.preset) ?? STYLE_PRESETS[0];

    const sliderSelect = (id: Parameters<typeof style.setSlider>[0]) => (
        <SettingsSelect
            value={style[id]}
            onChange={(level) => style.setSlider(id, level as SliderLevel)}
            options={SLIDER_LEVEL_OPTIONS}
            ariaLabel={STYLE_SLIDERS.find((s) => s.id === id)?.label ?? id}
            className="w-full sm:w-[176px]"
            menuMinWidth={130}
        />
    );

    return (
        <SettingsSection
            title="Tone & style"
        >
            <SettingsPanel flush>
                <SettingsRow
                    title="Preset"
                    description={preset.detail}
                    control={
                        <SettingsSelect
                            value={style.preset}
                            onChange={(id) => style.setPreset(id as StylePresetId)}
                            options={STYLE_PRESET_OPTIONS}
                            ariaLabel="Base style and tone"
                            className="w-full sm:w-[176px]"
                            menuMinWidth={200}
                        />
                    }
                />
                {STYLE_SLIDERS.map((slider) => (
                    <SettingsRow
                        key={slider.id}
                        title={slider.label}
                        control={sliderSelect(slider.id)}
                    />
                ))}
            </SettingsPanel>
        </SettingsSection>
    );
};

const CustomInstructionsSection: React.FC<{
    userProfile: UserProfile | null;
    onUpdateProfile: (profile: UserProfile | null) => void;
}> = ({ userProfile, onUpdateProfile }) => {
    const { showToast } = useToast();
    const [text, setText] = useState(userProfile?.customInstructions || '');

    useEffect(() => {
        if (userProfile?.customInstructions !== undefined) setText(userProfile.customInstructions);
    }, [userProfile?.customInstructions]);

    return (
        <SettingsSection
            title="Custom instructions"
        >
            <SettingsPanel flush>
                <SettingsRow
                    title="System instructions"
                    stacked
                    description="Applied to every prompt."
                    control={
                        <div>
                            <textarea
                                id="settings-custom-instructions"
                                value={text}
                                disabled={!userProfile}
                                onChange={(e) => setText(e.target.value.slice(0, 2000))}
                                onBlur={async () => {
                                    if (!userProfile) return;
                                    const next = text.trim();
                                    if (next === (userProfile.customInstructions ?? '').trim()) return;
                                    try {
                                        await dbService.updateUserProfile(userProfile.id, { customInstructions: next });
                                        onUpdateProfile({ ...userProfile, customInstructions: next });
                                    } catch {
                                        showToast('Failed to save your custom instructions.', 'error');
                                    }
                                }}
                                rows={5}
                                maxLength={2000}
                                placeholder={'e.g. Be direct and concise. Favor code examples over prose.'}
                                className={cn('w-full resize-y rounded-lg border border-[var(--st-border)] bg-[var(--st-sunken)] px-3 py-2 text-[13px] leading-[1.5] text-[var(--st-ink)] outline-none focus:border-[var(--st-border-strong)] min-h-[110px]')}
                            />
                            <p className="mt-1 text-right text-[11px] text-[var(--st-muted)]">
                                {text.length} of 2000 characters
                            </p>
                        </div>
                    }
                />
            </SettingsPanel>
        </SettingsSection>
    );
};

const ResponsesSection: React.FC<{
    userProfile: UserProfile | null;
    onUpdateProfile: (profile: UserProfile | null) => void;
}> = ({ userProfile, onUpdateProfile }) => {
    const { language, setLanguage } = useTranslation();
    const { showToast } = useToast();
    const savedStamp = useSavedStamp();
    const isLocalOnly = userProfile?.id === LOCAL_ONLY_UID;

    const pickLanguage = (lang: Language) => {
        setLanguage(lang);
        if (isLocalOnly) {
            updateLocalProfile({ language: lang });
            if (userProfile) onUpdateProfile({ ...userProfile, language: lang });
            savedStamp.markSaved();
            return;
        }
        if (userProfile) dbService.updateUserProfile(userProfile.id, { language: lang }).catch(() => {});
        savedStamp.markSaved();
    };

    const toggleFollowUpSuggestions = useCallback(async (enabled: boolean) => {
        if (!userProfile?.id) return;
        if (isLocalOnly) {
            updateLocalProfile({ followUpSuggestionsEnabled: enabled });
            onUpdateProfile({ ...userProfile, followUpSuggestionsEnabled: enabled });
            savedStamp.markSaved();
            return;
        }
        try {
            await dbService.updateUserProfile(userProfile.id, { followUpSuggestionsEnabled: enabled });
            onUpdateProfile({ ...userProfile, followUpSuggestionsEnabled: enabled });
            savedStamp.markSaved();
        } catch {
            showToast('Failed to save preference.', 'error');
        }
    }, [userProfile, isLocalOnly, onUpdateProfile, showToast, savedStamp]);

    return (
        <SettingsSection
            title="Responses"
            meta={<SavedStamp visible={savedStamp.saved} />}
        >
            <SettingsPanel flush>
                <SettingsRow
                    title="Language"
                    description="For assistant replies."
                    control={
                        <SettingsSelect
                            value={language}
                            onChange={pickLanguage}
                            options={LANGUAGE_OPTIONS}
                            ariaLabel="Reply language"
                            className="w-full sm:w-[196px]"
                            menuMinWidth={220}
                        />
                    }
                />
                <SettingsRow
                    title="Follow-up suggestions"
                    description="Suggested follow-ups under replies."
                    control={
                        <Switch
                            checked={userProfile?.followUpSuggestionsEnabled === true}
                            onChange={(on) => void toggleFollowUpSuggestions(on)}
                            label="Follow-up suggestions"
                            disabled={!userProfile}
                        />
                    }
                />
            </SettingsPanel>
        </SettingsSection>
    );
};

export const PersonalizationTab: React.FC<{
    userProfile: UserProfile | null;
    onUpdateProfile: (profile: UserProfile | null) => void;
}> = ({ userProfile, onUpdateProfile }) => (
    <div>
        <SettingsViewTitle
            title="Personalization"
        />
        <div className="mt-7 space-y-0">
            <StyleSection />
            <ResponsesSection userProfile={userProfile} onUpdateProfile={onUpdateProfile} />
            <CustomInstructionsSection userProfile={userProfile} onUpdateProfile={onUpdateProfile} />
            <ContextSettings embedded />
        </div>
    </div>
);
