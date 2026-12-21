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
  useIonAlert,
  useIonToast,
} from '@ionic/react';
import { closeCircleOutline } from 'ionicons/icons';
import React from 'react';
import { useAuth } from '../AuthContext';
import { usePlayer } from '../PlayerContext';
import { queueTrackIds } from '../playerUpNext';
import { displayTitle, errorMessage } from '../utils';

interface UpNextModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const UpNextModal: React.FC<UpNextModalProps> = ({ isOpen, onClose }) => {
  const player = usePlayer();
  const current = player.current;
  const { wrap } = useAuth();
  const [presentAlert] = useIonAlert();
  const [presentToast] = useIonToast();
  const songIds = queueTrackIds({ current, playingFromUpNext: player.playingFromUpNext, upNext: player.upNext });

  const saveAsPlaylist = () => {
    const ids = songIds;
    if (!ids.length) return;
    presentAlert({
      header: 'Save as playlist',
      message: `${ids.length} ${ids.length === 1 ? 'song' : 'songs'} from the queue.`,
      inputs: [{ name: 'name', placeholder: 'Playlist name' }],
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        {
          text: 'Save',
          handler: (data: { name?: string }) => {
            const name = String((data && data.name) || '').trim();
            if (!name) {
              presentToast({ message: 'Give the playlist a name.', duration: 2000, color: 'warning' });
              return false;
            }
            void (async () => {
              try {
                const created = await wrap((api) => api.createPlaylist(name, '', ids));
                if (!created) return;
                if (typeof created.track_count === 'number' && created.track_count < ids.length) {
                  // An older server makes the playlist but ignores the songs.
                  presentToast({
                    message: `Made “${name}”, but the server did not add the songs. Update the server and try again.`,
                    duration: 4000,
                    color: 'warning',
                  });
                  return;
                }
                presentToast({ message: `Saved “${name}”.`, duration: 1800, color: 'success' });
              } catch (error) {
                presentToast({ message: errorMessage(error), duration: 2800, color: 'danger' });
              }
            })();
            return true;
          },
        },
      ],
    });
  };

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
        <div className="ion-padding">
          <IonButton expand="block" fill="outline" onClick={saveAsPlaylist} disabled={!songIds.length || undefined}>
            Save as playlist
          </IonButton>
        </div>
      </IonContent>
    </IonModal>
  );
};

export default UpNextModal;
