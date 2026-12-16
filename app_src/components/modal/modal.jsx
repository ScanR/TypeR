import React from 'react';
import {useContext} from '../../context';
import {getUpdateTestConfig, locale, readStorage} from '../../utils';
import {readUxpMigrationState, startupUxpGuide} from '../../uxpMigration';
import config from '../../config';
import {getWhatsNewDock, isTourModal, restoreTourTuning, whatsNewSession} from '../../whatsNewSession';
import {getGuideStyle} from '../../whatsNewGuide';
import {fetchBody} from '../../network';
import {isStudioInstalled} from '../../openInStudio';
import {studioPromoDelay, waitForStudioPromo} from '../../studioPromoStartup';
import {prepareStudioExperiment} from '../../studioPromoExperiment';
import {
    STUDIO_PROMO_OFF_KEY,
    STUDIO_PROMO_RECORD_KEY,
    STUDIO_PROMO_URL,
    isInsideStudio,
    parseStudioPromo,
    shouldShowStudioPromo,
} from '../../studioPromo';

const modalLoaders = {
    help: () => import(/* webpackChunkName: "modal-help" */ './help'),
    walkthrough: () => import(/* webpackChunkName: "modal-walkthrough" */ './walkthrough'),
    whatsNew: () => import(/* webpackChunkName: "modal-whats-new" */ './whatsNew'),
    settings: () => import(/* webpackChunkName: "modal-settings" */ './settings'),
    editStyle: () => import(/* webpackChunkName: "modal-edit-style" */ './editStyle'),
    editFolder: () => import(/* webpackChunkName: "modal-edit-folder" */ './editFolder'),
    export: () => import(/* webpackChunkName: "modal-export" */ './export'),
    fontScanR: () => import(/* webpackChunkName: "modal-font-scan" */ './fontScanR'),
    update: () => import(/* webpackChunkName: "modal-update" */ './update'),
    uxpMigration: () => import(/* webpackChunkName: "modal-uxp-migration" */ './uxpMigration'),
    studioPromo: () => import(/* webpackChunkName: "modal-studio-promo" */ './studioPromo'),
};
const HelpModal = React.lazy(modalLoaders.help);
const WalkthroughModal = React.lazy(modalLoaders.walkthrough);
const WhatsNewModal = React.lazy(modalLoaders.whatsNew);
const SettingsModal = React.lazy(modalLoaders.settings);
const EditStyleModal = React.lazy(modalLoaders.editStyle);
const EditFolderModal = React.lazy(modalLoaders.editFolder);
const ExportModal = React.lazy(modalLoaders.export);
const FontScanRModal = React.lazy(modalLoaders.fontScanR);
const UpdateModal = React.lazy(modalLoaders.update);
const UxpMigrationModal = React.lazy(modalLoaders.uxpMigration);
const StudioPromoModal = React.lazy(modalLoaders.studioPromo);
let modalStylesPromise = null;
const loadModalStyles = () => {
    if (!modalStylesPromise) {
        modalStylesPromise = import(/* webpackChunkName: "modal-shell" */ './modal.scss');
    }
    return modalStylesPromise;
};

// The tip of the current tour step, under a window the tour sent the user
// to (settings, style editor): the guide itself is hidden behind it
const TourCoach = React.memo(function TourCoach() {
    const [, refresh] = React.useReducer((count) => count + 1, 0);
    React.useEffect(() => {
        const timer = setInterval(refresh, 400);
        return () => clearInterval(timer);
    }, []);
    const coach = whatsNewSession.coach;
    if (!coach) return null;
    const done = !!whatsNewSession.done[coach.stepId];
    return (
        <div className={`whats-new-coach hostBgdLight${done ? ' m-done' : ''}`} role="status">
            <div className="whats-new-coach-title">
                {done
                    ? '✓ ' + (locale.whatsNewCoachDone || 'Done! Close this window to go on with the guide.')
                    : whatsNewSession.course === 'walkthrough'
                        ? locale.walkthroughCoachTitle || 'TypeR guide'
                        : locale.whatsNewCoachTitle || 'TypeR 3.0 guide'}
            </div>
            <div>{coach.text}</div>
        </div>
    );
});

class ModalErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = {hasError: false};
    }

    static getDerivedStateFromError() {
        return {hasError: true};
    }

    componentDidUpdate(prevProps) {
        if (prevProps.modalType !== this.props.modalType && this.state.hasError) {
            this.setState({hasError: false});
        }
    }

    render() {
        if (!this.state.hasError) return this.props.children;
        return (
            <React.Fragment>
                <div className="app-modal-header hostBrdBotContrast">
                    <div className="app-modal-title">{locale.errorTitle}</div>
                </div>
                <div className="app-modal-body">
                    <div className="app-modal-body-inner article-format">
                        <p>{locale.modalLoadError || 'Unable to load this window. Please close and reopen TypeR.'}</p>
                    </div>
                </div>
                <div className="app-modal-footer hostBrdTopContrast">
                    <button className="topcoat-button--large" onClick={this.props.onClose}>{locale.close}</button>
                </div>
            </React.Fragment>
        );
    }
}

const Modal = React.memo(function Modal() {
    const context = useContext((state) => ({
        modalType: state.modalType,
        notFirstTime: state.notFirstTime,
        checkUpdates: state.checkUpdates,
        whatsNewSeen: state.whatsNewSeen,
        modalData: state.modalData,
        uiLayout: state.uiLayout,
    }));
    const close = React.useCallback(() => {
        context.dispatch({type: 'setModal'});
    }, [context.dispatch]);
    const [stylesReady, setStylesReady] = React.useState(false);

    let modalContent = null;
    let modalType = context.state.modalType;
    if (modalType === 'help') modalContent = <HelpModal />;
    else if (modalType === 'walkthrough') modalContent = <WalkthroughModal />;
    else if (modalType === 'whatsNew') modalContent = <WhatsNewModal />;
    else if (modalType === 'settings') modalContent = <SettingsModal />;
    else if (modalType === 'editStyle') modalContent = <EditStyleModal />;
    else if (modalType === 'editFolder') modalContent = <EditFolderModal />;
    else if (modalType === 'export') modalContent = <ExportModal />;
    else if (modalType === 'fontScanR') modalContent = <FontScanRModal />;
    else if (modalType === 'update') modalContent = <UpdateModal />;
    else if (modalType === 'uxpMigration') modalContent = <UxpMigrationModal />;
    else if (modalType === 'studioPromo') modalContent = <StudioPromoModal />;

    const openStartWindow = () => {
        if (!context.state.notFirstTime) {
            context.dispatch({type: 'showFirstRunWalkthrough'});
        } else if (context.state.whatsNewSeen !== config.whatsNewVersion) {
            context.dispatch({type: 'showWhatsNew'});
        }
    };

    // Legacy panel: the guide to the new TypeR comes first, and hands over to
    // the walkthrough or What's new when it closes. Runs before the effect
    // below opens it, which would otherwise count as closed.
    const uxpGuideOpen = React.useRef(false);
    React.useEffect(() => {
        if (!uxpGuideOpen.current || modalType === 'uxpMigration') return;
        uxpGuideOpen.current = false;
        if (!modalType) openStartWindow();
    }, [modalType]);

    React.useEffect(() => {
        // A TextShapeR lesson left by a tour Photoshop closed in the middle of
        if (!whatsNewSession.active) restoreTourTuning(context.dispatch);
        let guide = null;
        try {
            guide = startupUxpGuide({
                ...readUxpMigrationState(getUpdateTestConfig()),
                noticeHidden: readStorage('uxpInstalledNoticeHidden'),
                record: readStorage('uxpMigration'),
                now: Date.now(),
                notFirstTime: context.state.notFirstTime,
                checkUpdates: context.state.checkUpdates,
            });
        } catch (error) {
            console.warn('TypeR: UXP guide', error);
        }
        if (guide) {
            uxpGuideOpen.current = true;
            context.dispatch({type: 'setModal', modal: 'uxpMigration', data: guide});
        } else {
            openStartWindow();
        }
    }, []);

    // Decide once on mount, before the walkthrough updates the user's state.
    const promoStartup = React.useRef(null);
    const promoOpened = React.useRef(false);
    React.useEffect(() => {
        if (isInsideStudio()) return undefined;
        let testConfig = null;
        try {
            testConfig = getUpdateTestConfig();
        } catch (error) {}
        // Test mode shows it whatever the site and what was answered before
        if (testConfig && testConfig.forceStudioPromo) {
            promoStartup.current = {
                delay: 5000,
                data: {test: true, variant: testConfig.forceStudioPromo === 'D' ? 'D' : 'B'},
            };
            return undefined;
        }
        const whatsNewPending = context.state.whatsNewSeen !== config.whatsNewVersion;
        const delay = studioPromoDelay(context.state.notFirstTime, whatsNewPending, readStorage(STUDIO_PROMO_OFF_KEY));
        if (delay === null) return undefined;
        let active = true;
        const data = fetchBody(STUDIO_PROMO_URL, {}, 'json', 10000).then(async (response) => {
            const promo = parseStudioPromo(response);
            if (!active || promoOpened.current || !promo) return;
            if (!promo.experiment && !shouldShowStudioPromo({
                promo,
                record: readStorage(STUDIO_PROMO_RECORD_KEY),
                off: readStorage(STUDIO_PROMO_OFF_KEY),
                now: Date.now(),
            })) return;
            if (await isStudioInstalled() || !active || promoOpened.current) return;
            if (promo.experiment) {
                const experiment = prepareStudioExperiment(promo);
                return experiment && {experiment, variant: experiment.variant};
            }
            return {promo};
        }).catch(() => {
            // Offline or no switch on the site: nothing to show
        });
        promoStartup.current = {delay, data};
        return () => {
            active = false;
            promoStartup.current = null;
        };
    }, []);
    React.useEffect(() => {
        // A manual visit from the footer also consumes this startup's slot.
        if (modalType === 'studioPromo') promoOpened.current = true;
        if (!promoStartup.current || promoOpened.current || modalType || whatsNewSession.active) return undefined;
        if (!context.state.notFirstTime) return undefined;
        return waitForStudioPromo(promoStartup.current, (data) => {
            if (whatsNewSession.active || context.getState().modalType) return;
            promoOpened.current = true;
            context.dispatch({type: 'setModal', modal: 'studioPromo', data});
        });
    }, [context.state.notFirstTime, modalType]);

    // A window opened from a tour hands back to it on close
    React.useEffect(() => {
        if (!modalType && whatsNewSession.active) context.dispatch({type: 'setModal', modal: whatsNewSession.course});
    }, [modalType]);

    // The tours float over the panel so it stays usable
    const floating = isTourModal(modalType);
    const coached = !floating && whatsNewSession.active && !!whatsNewSession.coach &&
        whatsNewSession.coach.modal === modalType;

    // A window covers the panel. In Photoshop's own panel DOM (no WebView,
    // uxp-src/web/inpanel/style.scss), form fields are native widgets drawn
    // above everything: the panel's own fields under the window are hidden
    const covering = !!modalType && !floating;
    React.useEffect(() => {
        document.body.classList.toggle('typer-modal-open', covering);
        return () => document.body.classList.remove('typer-modal-open');
    }, [covering]);

    React.useEffect(() => {
        if (!modalType || stylesReady) return undefined;
        let active = true;
        const modalLoader = modalLoaders[modalType] || (() => Promise.resolve());
        Promise.all([loadModalStyles(), modalLoader()]).then(
            () => {
                if (active) setStylesReady(true);
            },
            () => {
                // Let the error boundary render a useful recovery message even
                // if a local chunk could not be read.
                if (active) setStylesReady(true);
            }
        );
        return () => {
            active = false;
        };
    }, [modalType, stylesReady]);

    return modalContent && stylesReady ? (
        <div className={`app-modal${floating ? ' app-modal--walkthrough' : ''}${coached ? ' app-modal--coached' : ''}`}>
            {!floating && <div className="app-modal-hatch hostBgd"></div>}
            {/* Own element for the tour: its dragged position never sticks to another window */}
            <div
                key={floating ? 'tour-' + modalType : 'modal'}
                className={`app-modal-inner hostBgdLight${floating ? ' app-modal-inner--walkthrough app-modal-inner--whats-new m-' + getWhatsNewDock(context.state.uiLayout) : ''}`}
                style={floating ? getGuideStyle() : undefined}
            >
                <ModalErrorBoundary modalType={modalType} onClose={close}>
                    <React.Suspense fallback={<div className="app-modal-body"><div className="app-modal-body-inner">{locale.loading || 'Loading...'}</div></div>}>
                        {modalContent}
                    </React.Suspense>
                </ModalErrorBoundary>
            </div>
            {coached && <TourCoach />}
        </div>
    ) : null;
});

export default Modal;
