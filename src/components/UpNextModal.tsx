import {
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonModal,
  IonTitle,
  IonToolbar,
} from '@ionic/react';
import { closeCircleOutline } from 'ionicons/icons';
import React from 'react';
import { usePlayer } from '../PlayerContext';
import { displayTitle } from '../utils';

interface UpNextModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const UpNextModal: React.FC<UpNextModalProps> = ({ isOpen, onClose }) => {
  const player = usePlayer();
  const current = player.current;

  return (
    <IonModal isOpen={isOpen} onDidDismiss={onClose}>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonButton onClick={player.clearQueue} disabled={!player.upNext.length || undefined}>Clear</IonButton>
          </IonButtons>
          <IonTitle>Up next</IonTitle>
          <IonButtons slot="end">
            <IonButton onClick={onClose}>Close</IonButton>
          </IonButtons>
        </IonToolbar>
      </IonHeader>
      <IonContent>
        {current ? (
          <IonList>
            <IonListHeader>Now playing</IonListHeader>
            <IonItem lines="none" className="track-playing">
              <IonLabel>
                <h2>{displayTitle(current)}</h2>
                {current.artist_name ? <p>{current.artist_name}</p> : null}
              </IonLabel>
            </IonItem>
          </IonList>
        ) : null}
        <IonList>
          <IonListHeader>Queued</IonListHeader>
          {player.upNext.length ? player.upNext.map((track, position) => (
            // The same song can be queued twice, so the position is part of the key.
            // eslint-disable-next-line react/no-array-index-key
            <IonItem key={`${position}-${track.id}`}>
              <IonLabel>
                <h2>{displayTitle(track)}</h2>
                {track.artist_name ? <p>{track.artist_name}</p> : null}
              </IonLabel>
              <IonButton
                slot="end"
                fill="clear"
                color="medium"
                aria-label={`Remove ${displayTitle(track)} from the queue`}
                onClick={() => player.removeFromQueue(position)}
              >
                <IonIcon slot="icon-only" icon={closeCircleOutline} />
              </IonButton>
            </IonItem>
          )) : (
            <IonItem lines="none">
              <IonLabel color="medium" className="ion-text-wrap">
                Hold a song in any list to add it here. When the queue is empty, playback carries on with the list you were playing.
              </IonLabel>
            </IonItem>
          )}
        </IonList>
      </IonContent>
    </IonModal>
  );
};

export default UpNextModal;
