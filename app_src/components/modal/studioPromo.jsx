import './studioPromo.scss';

import React from 'react';
import {FiX, FiZap, FiType, FiLayers, FiTool, FiHeart, FiGlobe, FiDownload} from 'react-icons/fi';

import {useModalClose} from '../../modalClose';
import {locale, openUrl, readStorage, writeToStorage} from '../../utils';
import {useContext} from '../../context';
import {
    STUDIO_PROMO_OFF_KEY,
    STUDIO_PROMO_RECORD_KEY,
    STUDIO_WEB_URL,
    closeStudioPromo,
} from '../../studioPromo';
import {reportStudioPromo} from '../../studioPromoExperiment';
import {studioDownloadUrl} from '../../openInStudio';
import preview from '../../assets/typer-studio-preview.jpg';
import logo from '../../assets/typer-logo-64.png';

const FEATURES = [
    {icon: FiZap, title: 'studioPromoFastTitle', text: 'studioPromoFastText'},
    {icon: FiType, title: 'studioPromoLetteringTitle', text: 'studioPromoLetteringText'},
    {icon: FiTool, title: 'studioPromoToolsTitle', text: 'studioPromoToolsText'},
    {icon: FiLayers, title: 'studioPromoPageTitle', text: 'studioPromoPageText'},
    {icon: FiHeart, title: 'studioPromoFreeTitle', text: 'studioPromoFreeText'},
];

const StudioPromoModal = React.memo(function StudioPromoModal() {
    const context = useContext((state) => ({modalData: state.modalData}));
    const data = context.state.modalData || {};
    const promo = data.promo;
    // Shown by the test mode: leaves no answer behind
    const [hideForGood, setHideForGood] = React.useState(false);

    const {variant, experiment} = data;
    const finished = React.useRef(false);
    React.useEffect(() => {
        if (!experiment || data.test) return undefined;
        // A collapsed Photoshop panel can start up before it becomes visible.
        const viewed = () => {
            if (document.hidden || finished.current) return;
            document.removeEventListener('visibilitychange', viewed);
            reportStudioPromo(experiment, 'view');
        };
        document.addEventListener('visibilitychange', viewed);
        viewed();
        return () => document.removeEventListener('visibilitychange', viewed);
    }, [experiment, data.test]);

    const finish = (action) => {
        if (finished.current) return;
        finished.current = true;
        if (action === 'download') openUrl(studioDownloadUrl());
        if (action === 'try') openUrl(STUDIO_WEB_URL);
        if (!data.test) {
            if (experiment) reportStudioPromo(experiment, action, hideForGood);
            if (promo) {
                const record = closeStudioPromo({
                    promo,
                    record: readStorage(STUDIO_PROMO_RECORD_KEY),
                    later: action === 'later' || action === 'close',
                    now: Date.now(),
                });
                writeToStorage({[STUDIO_PROMO_RECORD_KEY]: record});
            }
            if (hideForGood) writeToStorage({[STUDIO_PROMO_OFF_KEY]: true});
        }
        context.dispatch({type: 'setModal'});
    };
    const close = () => finish('close');
    useModalClose(close);

    return (
        <div className="studio-promo">
            <div className="studio-promo-body">
                <div className="studio-promo-hero">
                    <img src={preview} alt="" />
                    <span className="studio-promo-badge">{locale.studioPromoBadge}</span>
                    <button type="button" className="studio-promo-close" title={locale.close} onClick={close}>
                        <FiX size={14} />
                    </button>
                </div>
                <div className="studio-promo-content">
                    <div className="studio-promo-brand">
                        <img className="studio-promo-logo" src={logo} alt="" />
                        <span className="studio-promo-name">TypeR Studio</span>
                    </div>
                    {variant && <h2 className="studio-promo-headline">
                        {variant === 'B' ? locale.studioPromoHeadlineB : locale.studioPromoHeadlineD}
                    </h2>}
                    <p className="studio-promo-pitch">
                        {variant === 'D' ? locale.studioPromoPitchD : variant === 'B' ? locale.studioPromoPitchB : locale.studioPromoPitch}
                    </p>
                    <ul className="studio-promo-features">
                        {FEATURES.map(({icon: Icon, title, text}) => (
                            <li key={title}>
                                <Icon size={14} className="studio-promo-icon" />
                                <div>
                                    <b>{locale[title]}</b>
                                    <span>{locale[text]}</span>
                                </div>
                            </li>
                        ))}
                    </ul>
                    <div className="studio-promo-platforms">
                        <span><FiGlobe size={11} /> {locale.studioPromoBrowser}</span>
                        <span>Windows</span>
                        <span>macOS</span>
                        <span>Linux</span>
                    </div>
                </div>
                {variant === 'D' && <p className="studio-promo-challenge">{locale.studioPromoChallengeD}</p>}
            </div>
            <div className="studio-promo-actions hostBgdLight">
                <button type="button" className="topcoat-button--large--cta" onClick={() => finish('download')}>
                    <FiDownload size={14} /> {locale.studioPromoDownload}
                </button>
                <button type="button" className="topcoat-button--large" onClick={() => finish('try')}>
                    <FiGlobe size={14} /> {locale.studioPromoTry}
                </button>
            </div>
            {!data.manual && <div className="app-modal-footer hostBrdTopContrast studio-promo-footer">
                <label className="studio-promo-hide">
                    <input type="checkbox" checked={hideForGood} onChange={(e) => setHideForGood(e.target.checked)} />
                    <div className="settings-checkbox-custom"></div>
                    <span>{locale.studioPromoHide}</span>
                </label>
                <button type="button" className="topcoat-button--large--quiet" onClick={() => finish('later')}>
                    {locale.studioPromoLater}
                </button>
            </div>}
        </div>
    );
});

export default StudioPromoModal;
